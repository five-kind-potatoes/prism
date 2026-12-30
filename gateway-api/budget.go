package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	alertPercent = 80                   // 이만큼 쓰면 알리고, 저비용 전환 팀은 모델을 바꾼다
	noCap        = money(math.MaxInt64) // 예산을 넘어도 막지 않는다

	sweepEvery  = 30 * time.Second
	holdExpires = maxRequestTime + time.Minute // 이보다 오래된 예약은 서버가 꺼져 남은 것이다
)

// 예산을 넘을 때의 처리 방식
const (
	onLimitBlock     = "block"
	onLimitDowngrade = "downgrade"
)

// budgetCap은 이 팀이 지금 쓸 수 있는 최대 금액이다. 저비용 전환 팀은 원래 모델로 80%까지, 저비용 모델로 100%까지 쓴다.
func (l limits) budgetCap(cheaper bool) money {
	switch {
	case l.OnLimit == onLimitDowngrade && !cheaper:
		return l.Budget * alertPercent / 100
	case l.hasCap():
		return l.Budget
	}
	return noCap
}

// hasCap은 예산을 다 쓰면 막는 팀인지 알려준다. 알림만 받는 팀은 막지 않는다.
func (l limits) hasCap() bool { return l.OnLimit == onLimitBlock || l.OnLimit == onLimitDowngrade }

var errOverBudget = errors.New("예산 초과")

// hold는 요청 하나를 위해 DB에 예약한 금액이다. 요청이 끝나면 settle로 정산한다.
type hold struct {
	Amount money

	id     string
	caller caller
	month  time.Time // 예약한 달. 답변 도중 달이 바뀌어도 시작한 달에서 정산한다
}

// budget은 팀의 예산을 확인하고 정산한다. 테스트에서는 가짜를 넣는다.
type budget interface {
	// reserve는 LLM을 부르기 전에 최대 비용을 예약한다. 쓴 금액과 예약을 더해 most를 넘으면 errOverBudget이다.
	reserve(ctx context.Context, e *requestLog, amount, most money) (*hold, error)
	// extend는 재시도나 대체 API 때문에 금액이 더 필요할 때 더 예약한다.
	extend(ctx context.Context, h *hold, more, most money) error
	// settle은 예약을 실제 금액으로 바꾸고 요청 기록을 저장한다. e가 nil이면 기록하지 않는다.
	settle(ctx context.Context, h *hold, charged money, e *requestLog)
}

// dbBudget은 PostgreSQL에 예약한다. Redis가 비워지거나 서버가 꺼져도 예약이 남는다.
type dbBudget struct {
	db *pgxpool.Pool

	mu      sync.Mutex
	alerted map[string]bool // 이미 알린 팀, 달, 예산
}

func newDBBudget(db *pgxpool.Pool) *dbBudget {
	return &dbBudget{db: db, alerted: map[string]bool{}}
}

var korea = time.FixedZone("KST", 9*60*60)

func monthOf(t time.Time) time.Time {
	t = t.In(korea)
	return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, korea)
}

func (b *dbBudget) reserve(ctx context.Context, e *requestLog, amount, most money) (*hold, error) {
	// 서비스가 연결을 끊어도, 예약이 됐는지 알 수 없는 상태가 되지 않게 취소와 분리한다
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	h := &hold{Amount: amount, id: e.ID, caller: e.Caller, month: monthOf(time.Now())}
	month := h.month.Format(time.DateOnly)
	for {
		// 확인과 예약이 한 문장이라, 같은 팀의 다른 요청은 앞의 요청이 끝난 뒤의 금액을 본다
		done, err := b.db.Exec(ctx, `
			WITH allowed AS (
				UPDATE budget_months SET held_usd = held_usd + $3::numeric
				WHERE team_id = $1 AND month = $2::date AND spent_usd + held_usd + $3::numeric <= $4::numeric
				RETURNING team_id, month
			)
			INSERT INTO budget_holds (id, team_id, month, amount_usd, api_key_id, model_alias, is_streaming, task_name, prompt_version, user_id,
				requested_alias, route_reason)
			SELECT $5, team_id, month, $3::numeric, $6, $7, $8, NULLIF($9, ''), NULLIF($10, ''), NULLIF($11, ''),
				NULLIF($12, ''), NULLIF($13, '') FROM allowed`,
			e.Caller.TeamID, month, amount.String(), most.String(),
			e.ID, e.Caller.KeyID, e.Alias, e.Stream, e.Prism.Task, e.Prism.PromptVersion, e.Prism.User,
			e.Requested, e.RouteReason)
		if err != nil {
			return nil, limitsDown(e.Caller.TeamID, err)
		}
		if done.RowsAffected() > 0 {
			return h, nil
		}
		// 이 팀의 이번 달 첫 요청이면 장부를 만들고 다시 확인한다. 이미 있으면 예산이 모자란 것이다
		opened, err := b.db.Exec(ctx, `
			INSERT INTO budget_months (team_id, month, spent_usd)
			SELECT $1, $2::date, (
				SELECT COALESCE(sum(budget_usd), 0) FROM request_logs
				WHERE team_id = $1 AND created_at >= $3 AND created_at < $4
			)
			WHERE NOT EXISTS (SELECT 1 FROM budget_months WHERE team_id = $1 AND month = $2::date)
			ON CONFLICT DO NOTHING`,
			e.Caller.TeamID, month, h.month, h.month.AddDate(0, 1, 0))
		if err != nil {
			return nil, limitsDown(e.Caller.TeamID, err)
		}
		if opened.RowsAffected() == 0 && !b.justOpened(ctx, e.Caller.TeamID, month, amount, most) {
			return nil, errOverBudget
		}
	}
}

// justOpened는 다른 서버가 방금 장부를 만들어 다시 확인하면 통과할 수 있는지 본다.
func (b *dbBudget) justOpened(ctx context.Context, team int64, month string, amount, most money) (fits bool) {
	err := b.db.QueryRow(ctx, `
		SELECT spent_usd + held_usd + $3::numeric <= $4::numeric FROM budget_months
		WHERE team_id = $1 AND month = $2::date`, team, month, amount.String(), most.String()).Scan(&fits)
	return err == nil && fits
}

func (b *dbBudget) extend(ctx context.Context, h *hold, more, most money) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	done, err := b.db.Exec(ctx, `
		WITH allowed AS (
			UPDATE budget_months SET held_usd = held_usd + $3::numeric
			WHERE team_id = $1 AND month = $2::date AND spent_usd + held_usd + $3::numeric <= $4::numeric
			RETURNING 1
		)
		UPDATE budget_holds SET amount_usd = amount_usd + $3::numeric FROM allowed WHERE id = $5`,
		h.caller.TeamID, h.month.Format(time.DateOnly), more.String(), most.String(), h.id)
	if err != nil {
		return limitsDown(h.caller.TeamID, err)
	}
	if done.RowsAffected() == 0 {
		return errOverBudget
	}
	h.Amount += more
	return nil
}

func limitsDown(team int64, err error) error {
	log.Printf("예산 확인 실패: team=%d: %v", team, err)
	return errLimitsDown
}

func (b *dbBudget) settle(ctx context.Context, h *hold, charged money, e *requestLog) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	var spent money
	// 기록과 정산은 함께 저장되거나 함께 취소된다. 그래서 장부와 기록의 금액이 어긋나지 않는다
	err := pgx.BeginFunc(ctx, b.db, func(tx pgx.Tx) error {
		if e != nil {
			if err := insertLog(ctx, tx, *e); err != nil {
				return err
			}
		}
		return tx.QueryRow(ctx, `
			WITH done AS (DELETE FROM budget_holds WHERE id = $1 RETURNING team_id, month, amount_usd)
			UPDATE budget_months m SET held_usd = held_usd - done.amount_usd, spent_usd = spent_usd + $2::numeric
			FROM done WHERE m.team_id = done.team_id AND m.month = done.month
			RETURNING (m.spent_usd * 100000000)::bigint`, h.id, charged.String()).Scan(&spent)
	})
	if err != nil {
		// 예약이 남아 있으므로 sweep이 최대 비용으로 정리한다. 예산을 넘지는 않는다
		log.Printf("정산 실패, 최대 비용으로 남겨 둡니다: id=%s team=%d charged=%s: %v", h.id, h.caller.TeamID, charged, err)
		return
	}
	b.alertIfNeeded(ctx, h.caller, h.month, spent)
}

// watch는 서버가 꺼져 남은 예약을 정리한다. 서버가 여러 대여도 한 줄은 한 번만 정리된다.
func (b *dbBudget) watch(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(sweepEvery):
			if n, err := b.sweep(ctx); err != nil {
				log.Printf("남은 예약 정리 실패: %v", err)
			} else if n > 0 {
				log.Printf("남은 예약 %d건을 최대 비용으로 정리했습니다", n)
			}
		}
	}
}

// sweep은 오래된 예약을 최대 비용을 쓴 요청으로 기록한다. 실제 비용은 알 수 없어 비워 둔다.
func (b *dbBudget) sweep(ctx context.Context) (n int, err error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	err = b.db.QueryRow(ctx, `
		WITH gone AS (
			DELETE FROM budget_holds WHERE created_at < now() - make_interval(secs => $1) RETURNING *
		), logged AS (
			INSERT INTO request_logs (id, team_id, api_key_id, task_name, prompt_version, user_id, model_alias,
				is_streaming, status_code, error_code, latency_ms, budget_usd, created_at, requested_alias, route_reason)
			SELECT id, team_id, api_key_id, task_name, prompt_version, user_id, model_alias,
				is_streaming, 500, 'server_stopped', 0, amount_usd, created_at, requested_alias, route_reason
			FROM gone
		), settled AS (
			UPDATE budget_months m SET held_usd = held_usd - g.amount, spent_usd = spent_usd + g.amount
			FROM (SELECT team_id, month, sum(amount_usd) AS amount FROM gone GROUP BY team_id, month) g
			WHERE m.team_id = g.team_id AND m.month = g.month
		)
		SELECT count(*) FROM gone`, holdExpires.Seconds()).Scan(&n)
	return n, err
}

// alertIfNeeded는 쓴 금액이 예산의 80%를 넘으면 한 번만 알린다.
func (b *dbBudget) alertIfNeeded(ctx context.Context, c caller, month time.Time, spent money) {
	limit := c.Limits.Budget
	if limit == 0 || spent*100 < limit*alertPercent {
		return
	}
	name := fmt.Sprintf("%d/%s/%d", c.TeamID, month.Format("2006-01"), limit)
	b.mu.Lock()
	done := b.alerted[name]
	b.alerted[name] = true
	b.mu.Unlock()
	if done {
		return
	}
	saved, err := b.db.Exec(ctx, `
		INSERT INTO budget_alerts (team_id, month, budget_usd, used_usd)
		VALUES ($1, $2::date, $3::numeric, $4::numeric) ON CONFLICT DO NOTHING`,
		c.TeamID, month.Format(time.DateOnly), limit.String(), spent.String())
	if err != nil {
		log.Printf("예산 알림 저장 실패: team=%d: %v", c.TeamID, err)
		b.mu.Lock()
		delete(b.alerted, name) // 다음 요청에서 다시 알린다
		b.mu.Unlock()
		return
	}
	if saved.RowsAffected() > 0 { // 서버가 여러 대여도 한 번만 남긴다
		log.Printf("예산 알림: 팀 %q이 이번 달 예산 $%s의 %d%%를 넘었습니다. 지금까지 $%s", c.Team, limit, alertPercent, spent)
	}
}
