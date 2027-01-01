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
	case l.blocks():
		return l.Budget
	}
	return noCap
}

// blocks는 예산을 다 쓰면 막는 팀인지 알려준다. 알림만 받는 팀은 막지 않는다.
func (l limits) blocks() bool { return l.OnLimit == onLimitBlock || l.OnLimit == onLimitDowngrade }

// hasCap은 지켜야 할 금액이 하나라도 있는지 알려준다. 있으면 최대 비용을 알 수 없는 요청은 받지 않는다.
func (l limits) hasCap() bool { return l.blocks() || l.Service != nil || l.Employee != nil || l.HasOrg }

var (
	errOverBudget   = errors.New("팀 예산 초과")
	errOverService  = errors.New("서비스 한도 초과")
	errOverEmployee = errors.New("직원 한도 초과")
	errOverOrg      = errors.New("위 조직 예산 초과")
)

// hold는 요청 하나를 위해 DB에 예약한 금액이다. 요청이 끝나면 settle로 정산한다.
type hold struct {
	Amount money

	id     string
	caller caller
	month  time.Time // 예약한 달. 답변 도중 달이 바뀌어도 시작한 달에서 정산한다
}

// budget은 팀의 예산과 서비스, 직원의 한도를 확인하고 정산한다. 테스트에서는 가짜를 넣는다.
type budget interface {
	// reserve는 LLM을 부르기 전에 최대 비용을 예약한다. 팀이 쓴 금액과 예약을 더해 most를 넘으면 errOverBudget, 서비스 한도를 넘으면 errOverService, 직원 한도를 이미 다 썼으면 errOverEmployee, 위 조직의 예산을 넘으면 errOverOrg다.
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
	take := func(tx pgx.Tx) error {
		if err := h.add(ctx, tx, amount, most, true); err != nil {
			return err
		}
		if err := h.checkOrgs(ctx, tx); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			INSERT INTO budget_holds (id, team_id, service_id, month, amount_usd, api_key_id, model_alias, is_streaming, task_name, prompt_version, user_id,
				requested_alias, route_reason, account_id, run_id)
			VALUES ($1, $2, NULLIF($3::bigint, 0), $4::date, $5::numeric, $6, $7, $8, NULLIF($9, ''), NULLIF($10, ''), NULLIF($11, ''),
				NULLIF($12, ''), NULLIF($13, ''), NULLIF($14::bigint, 0), NULLIF($15, ''))`,
			e.ID, e.Caller.TeamID, e.Caller.ServiceID, h.day(), amount.String(),
			e.Caller.KeyID, e.Alias, e.Stream, e.Prism.Task, e.Prism.PromptVersion, e.Prism.User,
			e.Requested, e.RouteReason, e.Caller.AccountID, e.Prism.RunID)
		return err
	}
	err := pgx.BeginFunc(ctx, b.db, take)
	if errors.Is(err, errNoBook) { // 이번 달 첫 요청이다
		if err = b.open(ctx, h); err == nil {
			err = pgx.BeginFunc(ctx, b.db, take)
		}
	}
	if err != nil {
		return nil, budgetError(e.Caller.TeamID, err)
	}
	return h, nil
}

var errNoBook = errors.New("이번 달 장부가 없음")

func (h *hold) day() string { return h.month.Format(time.DateOnly) }

// add는 직원, 서비스, 팀의 장부에 예약을 더하고, 하나라도 한도를 넘으면 오류를 돌려준다. 그러면 트랜잭션이 모두 취소된다.
// 장부의 줄은 settle과 sweep에서도 항상 직원 → 서비스 → 팀 순서로 잠근다. 순서가 다르면 서로 기다리다 멈춘다.
// 줄을 잠근 뒤의 금액으로 확인하므로, 동시에 와도 팀 예산과 서비스 한도를 넘지 않는다.
// 직원 한도는 작아서, 최대 비용까지 들어가는지 보면 돈이 남아도 막힌다. 그래서 요청을 시작할 때 남은 금액이 있는지만 본다.
// 마지막 요청 하나만큼은 한도를 넘을 수 있다.
func (h *hold) add(ctx context.Context, tx pgx.Tx, amount, most money, isStart bool) error {
	c := h.caller
	employeeMost, serviceMost := noCap, noCap
	if c.Limits.Employee != nil && isStart {
		employeeMost = *c.Limits.Employee
	}
	if c.Limits.Service != nil {
		serviceMost = *c.Limits.Service
	}
	books := &pgx.Batch{} // 여러 문장을 한 번에 보내 줄을 잠그는 시간을 줄인다
	if c.AccountID != 0 {
		books.Queue(`
			UPDATE account_budget_months SET held_usd = held_usd + $3::numeric
			WHERE account_id = $1 AND month = $2::date
			RETURNING spent_usd + held_usd - $3::numeric < $4::numeric`, c.AccountID, h.day(), amount.String(), employeeMost.String())
	}
	if c.ServiceID != 0 {
		books.Queue(`
			UPDATE service_budget_months SET held_usd = held_usd + $3::numeric
			WHERE service_id = $1 AND month = $2::date
			RETURNING spent_usd + held_usd <= $4::numeric`, c.ServiceID, h.day(), amount.String(), serviceMost.String())
	}
	books.Queue(`
		UPDATE budget_months SET held_usd = held_usd + $3::numeric
		WHERE team_id = $1 AND month = $2::date
		RETURNING spent_usd + held_usd <= $4::numeric`, c.TeamID, h.day(), amount.String(), most.String())

	results := tx.SendBatch(ctx, books)
	defer results.Close()
	fits := func(over error) error {
		var ok bool
		switch err := results.QueryRow().Scan(&ok); {
		case errors.Is(err, pgx.ErrNoRows):
			return errNoBook
		case err != nil:
			return err
		case !ok:
			return over
		}
		return nil
	}
	if c.AccountID != 0 {
		if err := fits(errOverEmployee); err != nil {
			return err
		}
	}
	if c.ServiceID != 0 {
		if err := fits(errOverService); err != nil {
			return err
		}
	}
	if err := fits(errOverBudget); err != nil {
		return err
	}
	return results.Close()
}

// checkOrgs는 돈을 내는 팀부터 맨 위 조직까지, 예산을 정한 조직마다 아래 팀들의 장부를 모두 더해 확인한다.
// 조직의 장부를 따로 두지 않으므로 팀을 다른 본부로 옮겨도 금액이 어긋나지 않는다.
// add로 팀의 장부에 예약을 더한 뒤에 부른다. 조직의 줄을 잠그고 나서 더해야 동시에 온 다른 팀의 예약도 보인다.
// 정산은 쓴 금액이 예약보다 늘지 않아 조직의 줄을 잠그지 않는다.
func (h *hold) checkOrgs(ctx context.Context, tx pgx.Tx) error {
	if !h.caller.Limits.HasOrg {
		return nil
	}
	checks := &pgx.Batch{}
	checks.Queue(`
		SELECT t.id FROM org_line($1) o JOIN teams t ON t.id = o.id
		WHERE t.org_budget_usd IS NOT NULL ORDER BY o.depth FOR NO KEY UPDATE OF t`, h.caller.TeamID)
	checks.Queue(`
		SELECT COALESCE(bool_and(t.org_budget_usd >= (
			SELECT COALESCE(sum(b.spent_usd + b.held_usd), 0)
			FROM org_members(t.id) m JOIN budget_months b ON b.team_id = m.id AND b.month = $2::date
		)), true)
		FROM org_line($1) o JOIN teams t ON t.id = o.id WHERE t.org_budget_usd IS NOT NULL`, h.caller.TeamID, h.day())
	results := tx.SendBatch(ctx, checks)
	defer results.Close()
	if _, err := results.Exec(); err != nil {
		return err
	}
	var fits bool
	if err := results.QueryRow().Scan(&fits); err != nil {
		return err
	}
	if !fits {
		return errOverOrg
	}
	return results.Close()
}

// open은 이번 달 장부를 만든다. 이미 끝난 요청의 금액부터 시작한다. 다른 서버가 먼저 만들었으면 그대로 둔다.
func (b *dbBudget) open(ctx context.Context, h *hold) error {
	end := h.month.AddDate(0, 1, 0)
	if h.caller.AccountID != 0 {
		if _, err := b.db.Exec(ctx, `
			INSERT INTO account_budget_months (account_id, month, spent_usd)
			SELECT $1, $2::date, (
				SELECT COALESCE(sum(budget_usd), 0) FROM request_logs
				WHERE account_id = $1 AND created_at >= $3 AND created_at < $4
			)
			ON CONFLICT DO NOTHING`, h.caller.AccountID, h.day(), h.month, end); err != nil {
			return err
		}
	}
	if h.caller.ServiceID != 0 {
		if _, err := b.db.Exec(ctx, `
			INSERT INTO service_budget_months (service_id, month, spent_usd)
			SELECT $1, $2::date, (
				SELECT COALESCE(sum(r.budget_usd), 0) FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id
				WHERE k.service_id = $1 AND r.created_at >= $3 AND r.created_at < $4
			)
			ON CONFLICT DO NOTHING`, h.caller.ServiceID, h.day(), h.month, end); err != nil {
			return err
		}
	}
	_, err := b.db.Exec(ctx, `
		INSERT INTO budget_months (team_id, month, spent_usd)
		SELECT $1, $2::date, (
			SELECT COALESCE(sum(budget_usd), 0) FROM request_logs
			WHERE team_id = $1 AND created_at >= $3 AND created_at < $4
		)
		ON CONFLICT DO NOTHING`, h.caller.TeamID, h.day(), h.month, end)
	return err
}

func (b *dbBudget) extend(ctx context.Context, h *hold, more, most money) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	err := pgx.BeginFunc(ctx, b.db, func(tx pgx.Tx) error {
		if err := h.add(ctx, tx, more, most, false); err != nil {
			return err
		}
		if err := h.checkOrgs(ctx, tx); err != nil {
			return err
		}
		done, err := tx.Exec(ctx, `UPDATE budget_holds SET amount_usd = amount_usd + $2::numeric WHERE id = $1`, h.id, more.String())
		if err == nil && done.RowsAffected() == 0 {
			err = errors.New("예약이 이미 정리됨")
		}
		return err
	})
	if err != nil {
		return budgetError(h.caller.TeamID, err)
	}
	h.Amount += more
	return nil
}

// budgetError는 한도를 넘은 것과 확인하지 못한 것을 구분한다.
func budgetError(team int64, err error) error {
	if errors.Is(err, errOverBudget) || errors.Is(err, errOverService) || errors.Is(err, errOverEmployee) || errors.Is(err, errOverOrg) {
		return err
	}
	return limitsDown(team, err)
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
	err := pgx.BeginFunc(ctx, b.db, func(tx pgx.Tx) (err error) {
		if e != nil {
			if err := insertLog(ctx, tx, *e); err != nil {
				return err
			}
		}
		var done finished
		if err := tx.QueryRow(ctx, `DELETE FROM budget_holds WHERE id = $1
			RETURNING COALESCE(account_id, 0), COALESCE(service_id, 0), team_id, month, amount_usd::text`, h.id,
		).Scan(&done.account, &done.service, &done.team, &done.month, &done.held); err != nil {
			return err
		}
		done.spent = charged.String()
		spent, err = done.close(ctx, tx)
		return err
	})
	if err != nil {
		// 예약이 남아 있으므로 sweep이 최대 비용으로 정리한다. 예산을 넘지는 않는다
		log.Printf("정산 실패, 최대 비용으로 남겨 둡니다: id=%s team=%d charged=%s: %v", h.id, h.caller.TeamID, charged, err)
		return
	}
	b.alertIfNeeded(ctx, h.caller, h.month, spent)
	b.alertOrgs(ctx, h)
}

// finished는 끝난 예약이다. 금액은 DB의 numeric을 글자 그대로 옮긴다.
type finished struct {
	account, service, team int64 // account나 service가 0이면 그 장부에는 예약하지 않았다
	month                  time.Time
	held, spent            string
}

// close는 장부에서 예약을 풀고 쓴 금액을 더한다. add와 같은 순서로 잠근다. 팀이 이번 달 쓴 금액을 돌려준다.
func (f finished) close(ctx context.Context, tx pgx.Tx) (teamSpent money, err error) {
	if f.account != 0 {
		if _, err := tx.Exec(ctx, `
			UPDATE account_budget_months SET held_usd = held_usd - $3::numeric, spent_usd = spent_usd + $4::numeric
			WHERE account_id = $1 AND month = $2`, f.account, f.month, f.held, f.spent); err != nil {
			return 0, err
		}
	}
	if f.service != 0 {
		if _, err := tx.Exec(ctx, `
			UPDATE service_budget_months SET held_usd = held_usd - $3::numeric, spent_usd = spent_usd + $4::numeric
			WHERE service_id = $1 AND month = $2`, f.service, f.month, f.held, f.spent); err != nil {
			return 0, err
		}
	}
	err = tx.QueryRow(ctx, `
		UPDATE budget_months SET held_usd = held_usd - $3::numeric, spent_usd = spent_usd + $4::numeric
		WHERE team_id = $1 AND month = $2
		RETURNING (spent_usd * 100000000)::bigint`, f.team, f.month, f.held, f.spent).Scan(&teamSpent)
	return teamSpent, err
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
// 장부를 정해진 순서로 잠그려고 한 건씩 정리한다.
func (b *dbBudget) sweep(ctx context.Context) (n int, err error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for {
		err := pgx.BeginFunc(ctx, b.db, func(tx pgx.Tx) error {
			var gone finished
			if err := tx.QueryRow(ctx, `
				WITH gone AS (
					DELETE FROM budget_holds WHERE id = (
						SELECT id FROM budget_holds WHERE created_at < now() - make_interval(secs => $1)
						ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED
					) RETURNING *
				), logged AS (
					INSERT INTO request_logs (id, team_id, api_key_id, task_name, prompt_version, user_id, model_alias,
						is_streaming, status_code, error_code, latency_ms, budget_usd, created_at, requested_alias, route_reason, account_id, run_id)
					SELECT id, team_id, api_key_id, task_name, prompt_version, user_id, model_alias,
						is_streaming, 500, 'server_stopped', 0, amount_usd, created_at, requested_alias, route_reason, account_id, run_id
					FROM gone
				)
				SELECT COALESCE(account_id, 0), COALESCE(service_id, 0), team_id, month, amount_usd::text FROM gone`, holdExpires.Seconds(),
			).Scan(&gone.account, &gone.service, &gone.team, &gone.month, &gone.held); err != nil {
				return err
			}
			gone.spent = gone.held
			_, err := gone.close(ctx, tx)
			return err
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return n, nil
		}
		if err != nil {
			return n, err
		}
		n++
	}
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

// alertOrgs는 돈을 낸 팀부터 맨 위 조직까지, 아래 팀들이 쓴 금액이 조직 전체 예산의 80%를 넘은 곳을 한 번만 알린다.
// 정산을 저장한 뒤에 더하므로, 여러 팀이 동시에 끝나도 마지막 요청이 모두 본다.
func (b *dbBudget) alertOrgs(ctx context.Context, h *hold) {
	if !h.caller.Limits.HasOrg {
		return
	}
	rows, err := b.db.Query(ctx, `
		WITH line AS (
			SELECT t.id, t.org_budget_usd AS budget, (
				SELECT COALESCE(sum(b.spent_usd), 0)
				FROM org_members(t.id) m JOIN budget_months b ON b.team_id = m.id AND b.month = $2::date
			) AS spent
			FROM org_line($1) o JOIN teams t ON t.id = o.id WHERE t.org_budget_usd > 0
		), saved AS (
			INSERT INTO budget_alerts (team_id, month, budget_usd, used_usd, is_org)
			SELECT id, $2::date, budget, spent, true FROM line WHERE spent * 100 >= budget * $3
			ON CONFLICT DO NOTHING RETURNING team_id, budget_usd, used_usd
		)
		SELECT t.name, s.budget_usd::text, s.used_usd::text FROM saved s JOIN teams t ON t.id = s.team_id`,
		h.caller.TeamID, h.day(), alertPercent)
	if err == nil {
		var name, limit, spent string
		_, err = pgx.ForEachRow(rows, []any{&name, &limit, &spent}, func() error {
			log.Printf("예산 알림: 조직 %q이 이번 달 전체 예산 $%s의 %d%%를 넘었습니다. 지금까지 $%s", name, limit, alertPercent, spent)
			return nil
		})
	}
	if err != nil {
		log.Printf("조직 예산 알림 저장 실패: team=%d: %v", h.caller.TeamID, err) // 다음 요청에서 다시 알린다
	}
}
