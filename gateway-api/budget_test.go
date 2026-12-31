package main

import (
	"context"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// memBudget은 DB 없이 예산을 센다. 정산한 요청의 기록은 logs로 나온다.
// DB에 예약하는 dbBudget은 아래의 테스트에서 진짜 PostgreSQL로 확인한다.
type memBudget struct {
	sync.Mutex
	spent, held money
	logs        chan requestLog
}

func (b *memBudget) reserve(_ context.Context, e *requestLog, amount, most money) (*hold, error) {
	h := &hold{id: e.ID, caller: e.Caller}
	return h, b.extend(nil, h, amount, most)
}

func (b *memBudget) extend(_ context.Context, h *hold, more, most money) error {
	b.Lock()
	defer b.Unlock()
	if b.spent+b.held+more > most {
		return errOverBudget
	}
	b.held += more
	h.Amount += more
	return nil
}

func (b *memBudget) settle(_ context.Context, h *hold, charged money, e *requestLog) {
	b.Lock()
	b.held -= h.Amount
	b.spent += charged
	b.Unlock()
	if e != nil {
		b.logs <- *e
	}
}

func TestMonthStartsInKorea(t *testing.T) {
	at := time.Date(2026, 12, 31, 15, 0, 0, 0, time.UTC) // 한국은 1월 1일 0시
	if got := monthOf(at).Format("2006-01"); got != "2027-01" {
		t.Errorf("달 = %s", got)
	}
	if got := monthOf(at.Add(-time.Second)).Format("2006-01"); got != "2026-12" {
		t.Errorf("달 = %s", got)
	}
}

// testDB는 팀 하나를 만들고, 끝나면 그 팀의 데이터를 지운다. DB가 없으면 건너뛴다.
// 실행: docker compose run --rm gateway-test
func testDB(t *testing.T) (*dbBudget, caller) {
	t.Helper()
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL이 없어 건너뜀")
	}
	db, err := pgxpool.New(context.Background(), url)
	if err != nil {
		t.Fatal(err)
	}
	ctx, c := context.Background(), caller{Team: "test-" + newRequestID()}
	hash := []byte(c.Team[:32])
	if err := db.QueryRow(ctx, `INSERT INTO teams (name) VALUES ($1) RETURNING id`, c.Team).Scan(&c.TeamID); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, `INSERT INTO services (team_id, name) VALUES ($1, 'test') RETURNING id`, c.TeamID).Scan(&c.ServiceID); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow(ctx, `INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash) VALUES ($1, $2, 'test', 'test', $3) RETURNING id`, c.TeamID, c.ServiceID, hash).Scan(&c.KeyID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec(ctx, `DELETE FROM budget_holds WHERE team_id = $1`, c.TeamID)
		db.Exec(ctx, `DELETE FROM service_budget_months WHERE service_id IN (SELECT id FROM services WHERE team_id = $1)`, c.TeamID)
		db.Exec(ctx, `DELETE FROM account_budget_months WHERE account_id IN (SELECT id FROM login_accounts WHERE team_id = $1)`, c.TeamID)
		db.Exec(ctx, `UPDATE api_keys SET account_id = NULL WHERE team_id = $1`, c.TeamID)
		db.Exec(ctx, `UPDATE request_logs SET account_id = NULL WHERE team_id = $1`, c.TeamID)
		db.Exec(ctx, `DELETE FROM login_accounts WHERE team_id = $1`, c.TeamID)
		for _, table := range []string{"budget_alerts", "budget_holds", "budget_months", "request_logs", "api_keys", "services"} {
			if _, err := db.Exec(ctx, `DELETE FROM `+table+` WHERE team_id = $1`, c.TeamID); err != nil {
				t.Error(err)
			}
		}
		db.Exec(ctx, `DELETE FROM teams WHERE id = $1`, c.TeamID)
		db.Close()
	})
	return newDBBudget(db), c
}

func entryOf(c caller) *requestLog {
	return &requestLog{ID: newRequestID(), Caller: c, Alias: "a", Status: 200, Prism: prismInfo{User: "emp-1"}}
}

// book은 장부의 사용액과 예약, 요청 기록의 합계를 돌려준다.
func book(t *testing.T, b *dbBudget, c caller) (spent, held, logged money) {
	t.Helper()
	err := b.db.QueryRow(t.Context(), `
		SELECT (spent_usd * 100000000)::bigint, (held_usd * 100000000)::bigint,
		       (SELECT COALESCE(sum(budget_usd) * 100000000, 0)::bigint FROM request_logs WHERE team_id = $1)
		FROM budget_months WHERE team_id = $1`, c.TeamID).Scan(&spent, &held, &logged)
	if err != nil {
		t.Fatal(err)
	}
	return spent, held, logged
}

func settle(t *testing.T, b *dbBudget, h *hold, e *requestLog, charged money) {
	t.Helper()
	e.Budget = &charged
	b.settle(t.Context(), h, charged, e)
}

func TestDBBudgetHoldsUnderConcurrency(t *testing.T) {
	b, c := testDB(t)
	other := newDBBudget(b.db) // 다른 서버
	var passed atomic.Int64
	var all sync.WaitGroup
	type kept struct {
		h *hold
		e *requestLog
	}
	holds := make(chan kept, 100)
	for i := range 100 {
		all.Go(func() {
			server, e := b, entryOf(c)
			if i%2 == 0 {
				server = other
			}
			h, err := server.reserve(t.Context(), e, 3*dollar, 10*dollar)
			if err == nil {
				passed.Add(1)
				holds <- kept{h, e}
			} else if !errors.Is(err, errOverBudget) {
				t.Error(err)
			}
		})
	}
	all.Wait()
	if passed.Load() != 3 {
		t.Fatalf("통과한 요청 = %d, 기대값 3", passed.Load())
	}
	for range 3 { // 실제로는 1달러씩만 썼다
		k := <-holds
		settle(t, b, k.h, k.e, dollar)
	}
	if spent, held, logged := book(t, b, c); spent != 3*dollar || held != 0 || logged != spent {
		t.Errorf("사용액 = %s, 예약 = %s, 기록 = %s", spent, held, logged)
	}
	for i, want := range []error{nil, nil, errOverBudget} { // 7달러가 남았다
		if _, err := b.reserve(t.Context(), entryOf(c), 3*dollar, 10*dollar); !errors.Is(err, want) {
			t.Errorf("%d번째 = %v, 기대값 %v", i+1, err, want)
		}
	}
	if _, err := b.reserve(t.Context(), entryOf(c), 3*dollar, noCap); err != nil {
		t.Errorf("차단하지 않는 팀이 거부됐다: %v", err)
	}
}

func TestDBBudgetExtend(t *testing.T) {
	b, c := testDB(t)
	e := entryOf(c)
	h, err := b.reserve(t.Context(), e, 2*dollar, 5*dollar)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.extend(t.Context(), h, 2*dollar, 5*dollar); err != nil || h.Amount != 4*dollar {
		t.Fatalf("금액 = %v, 오류 = %v", h.Amount, err)
	}
	if err := b.extend(t.Context(), h, 2*dollar, 5*dollar); !errors.Is(err, errOverBudget) {
		t.Errorf("오류 = %v", err)
	}
	settle(t, b, h, e, dollar)
	if spent, held, _ := book(t, b, c); spent != dollar || held != 0 {
		t.Errorf("사용액 = %s, 예약 = %s", spent, held)
	}
	h, _ = b.reserve(t.Context(), entryOf(c), dollar, 5*dollar)
	b.settle(t.Context(), h, 0, nil) // 기록하지 않는 요청도 예약은 푼다
	if spent, held, logged := book(t, b, c); spent != dollar || held != 0 || logged != dollar {
		t.Errorf("사용액 = %s, 예약 = %s, 기록 = %s", spent, held, logged)
	}
}

func TestDBBudgetOpensFromLogs(t *testing.T) {
	b, c := testDB(t)
	for _, at := range []time.Time{time.Now(), monthOf(time.Now()).Add(-time.Hour)} { // 이번 달과 지난달
		if _, err := b.db.Exec(t.Context(), `
			INSERT INTO request_logs (id, team_id, api_key_id, model_alias, is_streaming, status_code, latency_ms, budget_usd, created_at)
			VALUES ($1, $2, $3, 'a', false, 200, 1, 8, $4)`, newRequestID(), c.TeamID, c.KeyID, at); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := b.reserve(t.Context(), entryOf(c), 3*dollar, 10*dollar); !errors.Is(err, errOverBudget) {
		t.Errorf("이미 쓴 금액이 예산에 들어가지 않았다: %v", err)
	}
	if _, err := b.reserve(t.Context(), entryOf(c), 2*dollar, 10*dollar); err != nil {
		t.Errorf("지난달에 쓴 금액이 들어갔다: %v", err)
	}
}

func TestDBBudgetSweepsAfterServerStops(t *testing.T) {
	b, c := testDB(t)
	old, live := entryOf(c), entryOf(c)
	old.Requested, old.RouteReason = "prism-auto", "embedding_router"
	oldHold, _ := b.reserve(t.Context(), old, 2*dollar, 10*dollar)
	liveHold, err := b.reserve(t.Context(), live, dollar, 10*dollar)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.db.Exec(t.Context(), `UPDATE budget_holds SET created_at = now() - make_interval(secs => $2) WHERE id = $1`,
		old.ID, holdExpires.Seconds()+1); err != nil {
		t.Fatal(err)
	}
	if _, err := b.sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	if spent, held, logged := book(t, b, c); spent != 2*dollar || held != dollar || logged != 2*dollar {
		t.Errorf("사용액 = %s, 예약 = %s, 기록 = %s", spent, held, logged)
	}
	var code, user string
	if err := b.db.QueryRow(t.Context(), `SELECT error_code, user_id FROM request_logs WHERE id = $1 AND cost_usd IS NULL`, old.ID).Scan(&code, &user); err != nil || code != "server_stopped" || user != "emp-1" {
		t.Errorf("기록 = %s %s, 오류 = %v", code, user, err)
	}
	var requested, reason string
	if err := b.db.QueryRow(t.Context(), `SELECT requested_alias, route_reason FROM request_logs WHERE id = $1`, old.ID).Scan(&requested, &reason); err != nil || requested != "prism-auto" || reason != "embedding_router" {
		t.Errorf("라우터의 판단 = %s %s, 오류 = %v", requested, reason, err)
	}
	settle(t, b, oldHold, old, dollar) // 이미 정리한 요청은 두 번 세지 않는다
	settle(t, b, liveHold, live, dollar)
	if spent, held, logged := book(t, b, c); spent != 3*dollar || held != 0 || logged != 3*dollar {
		t.Errorf("사용액 = %s, 예약 = %s, 기록 = %s", spent, held, logged)
	}
}

func TestDBBudgetAlertsOnce(t *testing.T) {
	b, c := testDB(t)
	c.Limits.Budget = 10 * dollar
	for i, want := range []int{0, 1, 1} { // 4달러, 8달러(80%), 9달러
		e := entryOf(c)
		h, err := b.reserve(t.Context(), e, dollar, 10*dollar)
		if err != nil {
			t.Fatal(err)
		}
		settle(t, b, h, e, []money{4, 4, 1}[i]*dollar)
		var got int
		if err := b.db.QueryRow(t.Context(), `SELECT count(*) FROM budget_alerts WHERE team_id = $1`, c.TeamID).Scan(&got); err != nil || got != want {
			t.Errorf("%d번째 뒤 알림 = %d, 기대값 %d, 오류 = %v", i+1, got, want, err)
		}
	}
}

func TestDBBudgetDown(t *testing.T) {
	b, c := testDB(t)
	down, err := pgxpool.New(t.Context(), "postgres://nobody@127.0.0.1:1/none?connect_timeout=1")
	if err != nil {
		t.Fatal(err)
	}
	defer down.Close()
	b = newDBBudget(down)
	if _, err := b.reserve(t.Context(), entryOf(c), dollar, noCap); !errors.Is(err, errLimitsDown) {
		t.Errorf("DB가 고장 났을 때 = %v", err)
	}
}

// serviceBook은 서비스 장부의 사용액과 예약을 돌려준다.
func serviceBook(t *testing.T, b *dbBudget, c caller) (spent, held money) {
	t.Helper()
	err := b.db.QueryRow(t.Context(), `
		SELECT (spent_usd * 100000000)::bigint, (held_usd * 100000000)::bigint
		FROM service_budget_months WHERE service_id = $1`, c.ServiceID).Scan(&spent, &held)
	if err != nil {
		t.Fatal(err)
	}
	return spent, held
}

// otherService는 같은 팀에 서비스와 키를 하나 더 만든다.
func otherService(t *testing.T, b *dbBudget, c caller) caller {
	t.Helper()
	if err := b.db.QueryRow(t.Context(), `INSERT INTO services (team_id, name) VALUES ($1, 'other') RETURNING id`, c.TeamID).Scan(&c.ServiceID); err != nil {
		t.Fatal(err)
	}
	if err := b.db.QueryRow(t.Context(), `INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash)
		VALUES ($1, $2, 'other', 'test', sha256($3::text::bytea)) RETURNING id`, c.TeamID, c.ServiceID, c.Team).Scan(&c.KeyID); err != nil {
		t.Fatal(err)
	}
	c.Limits.Service = nil
	return c
}

func dollars(n money) *money { n *= dollar; return &n }

func TestServiceLimitBlocksOnlyThatService(t *testing.T) {
	b, c := testDB(t)
	c.Limits.Service = dollars(5)
	other := otherService(t, b, c)
	if _, err := b.reserve(t.Context(), entryOf(c), 3*dollar, 100*dollar); err != nil {
		t.Fatal(err)
	}
	if _, err := b.reserve(t.Context(), entryOf(c), 3*dollar, 100*dollar); !errors.Is(err, errOverService) {
		t.Errorf("서비스 한도를 넘었는데 = %v", err)
	}
	if _, held, _ := book(t, b, c); held != 3*dollar {
		t.Errorf("거부한 요청이 팀 예산에 예약을 남겼다: %s", held)
	}
	if _, err := b.reserve(t.Context(), entryOf(other), 3*dollar, 100*dollar); err != nil {
		t.Errorf("같은 팀의 다른 서비스가 막혔다: %v", err)
	}
	if _, err := b.reserve(t.Context(), entryOf(other), 5*dollar, 10*dollar); !errors.Is(err, errOverBudget) {
		t.Errorf("팀 예산을 넘었는데 = %v", err)
	}
	if _, held := serviceBook(t, b, other); held != 3*dollar {
		t.Errorf("거부한 요청이 서비스 한도에 예약을 남겼다: %s", held)
	}
}

func TestServiceLimitZeroBlocksEverything(t *testing.T) {
	b, c := testDB(t)
	c.Limits.Service = dollars(0)
	if _, err := b.reserve(t.Context(), entryOf(c), 1, noCap); !errors.Is(err, errOverService) {
		t.Errorf("한도가 0인데 = %v", err)
	}
}

func TestServiceLimitHoldsUnderConcurrency(t *testing.T) {
	b, c := testDB(t)
	c.Limits.Service = dollars(10)
	other := otherService(t, b, c) // 두 서비스가 팀 장부를 함께 잠근다
	var passed atomic.Int64
	var all sync.WaitGroup
	for i := range 100 {
		all.Go(func() {
			who := c
			if i%2 == 0 {
				who = other
			}
			e := entryOf(who)
			h, err := b.reserve(t.Context(), e, 3*dollar, noCap)
			switch {
			case err == nil && who.ServiceID == c.ServiceID:
				passed.Add(1)
			case err == nil:
				settle(t, b, h, e, dollar) // 정산과 예약이 섞여도 서로 멈추지 않는다
			case !errors.Is(err, errOverService):
				t.Error(err)
			}
		})
	}
	all.Wait()
	if passed.Load() != 3 {
		t.Errorf("통과한 요청 = %d, 기대값 3", passed.Load())
	}
	if spent, held := serviceBook(t, b, other); spent != 50*dollar || held != 0 {
		t.Errorf("다른 서비스의 사용액 = %s, 예약 = %s", spent, held)
	}
	if spent, held, _ := book(t, b, c); spent != 50*dollar || held != 9*dollar {
		t.Errorf("팀의 사용액 = %s, 예약 = %s", spent, held)
	}
}

func TestServiceLimitExtendSettleAndSweep(t *testing.T) {
	b, c := testDB(t)
	c.Limits.Service = dollars(5)
	e := entryOf(c)
	h, err := b.reserve(t.Context(), e, 2*dollar, noCap)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.extend(t.Context(), h, 4*dollar, noCap); !errors.Is(err, errOverService) {
		t.Errorf("더 예약할 때 서비스 한도 = %v", err)
	}
	if err := b.extend(t.Context(), h, 2*dollar, noCap); err != nil {
		t.Error(err)
	}
	settle(t, b, h, e, dollar)
	if spent, held := serviceBook(t, b, c); spent != dollar || held != 0 {
		t.Errorf("정산 뒤 사용액 = %s, 예약 = %s", spent, held)
	}

	// 서버가 꺼져 남은 예약. 하나는 서비스 장부를 모르는 이전 버전 서버가 만들었다
	b.reserve(t.Context(), entryOf(c), 2*dollar, noCap)
	before := c
	before.ServiceID = 0
	b.reserve(t.Context(), entryOf(before), dollar, noCap)
	if _, err := b.db.Exec(t.Context(), `UPDATE budget_holds SET created_at = now() - interval '1 hour' WHERE team_id = $1`, c.TeamID); err != nil {
		t.Fatal(err)
	}
	if _, err := b.sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	if spent, held := serviceBook(t, b, c); spent != 3*dollar || held != 0 {
		t.Errorf("정리 뒤 서비스 사용액 = %s, 예약 = %s", spent, held)
	}
	if spent, held, logged := book(t, b, c); spent != 4*dollar || held != 0 || logged != spent {
		t.Errorf("정리 뒤 팀 사용액 = %s, 예약 = %s, 기록 = %s", spent, held, logged)
	}
}

// 키를 교체하거나 달 중간에 한도를 정해도, 이미 쓴 금액이 이어진다.
func TestServiceBookOpensFromLogsOfAllKeys(t *testing.T) {
	b, c := testDB(t)
	for i := range 2 {
		var key int64
		if err := b.db.QueryRow(t.Context(), `INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash, replaced_at)
			VALUES ($1, $2, 'test', 'test', sha256($3::text::bytea), now()) RETURNING id`, c.TeamID, c.ServiceID, c.Team+string(rune('a'+i))).Scan(&key); err != nil {
			t.Fatal(err)
		}
		if _, err := b.db.Exec(t.Context(), `
			INSERT INTO request_logs (id, team_id, api_key_id, model_alias, is_streaming, status_code, latency_ms, budget_usd)
			VALUES ($1, $2, $3, 'a', false, 200, 1, 4)`, newRequestID(), c.TeamID, key); err != nil {
			t.Fatal(err)
		}
	}
	c.Limits.Service = dollars(10)
	if _, err := b.reserve(t.Context(), entryOf(c), 3*dollar, noCap); !errors.Is(err, errOverService) {
		t.Errorf("이전 키로 쓴 8달러가 들어가지 않았다: %v", err)
	}
	if _, err := b.reserve(t.Context(), entryOf(c), 2*dollar, noCap); err != nil {
		t.Error(err)
	}
}

func TestFindCallerReadsService(t *testing.T) {
	b, c := testDB(t)
	find := findCallerInDB(b.db)
	hash := []byte(c.Team[:32])
	got, err := find(t.Context(), hash)
	if err != nil || got.ServiceID != c.ServiceID || got.Limits.Service != nil {
		t.Errorf("찾은 서비스 = %+v, 오류 = %v", got, err)
	}
	b.db.Exec(t.Context(), `UPDATE services SET monthly_limit_usd = 5 WHERE id = $1`, c.ServiceID)
	if got, err = find(t.Context(), hash); err != nil || got.Limits.Service == nil || *got.Limits.Service != 5*dollar {
		t.Errorf("한도 = %v, 오류 = %v", got.Limits.Service, err)
	}
	b.db.Exec(t.Context(), `UPDATE api_keys SET service_id = NULL WHERE id = $1`, c.KeyID)
	if got, err = find(t.Context(), hash); err != nil || got.ServiceID != 0 {
		t.Errorf("서비스가 없는 키 = %+v, 오류 = %v", got, err)
	}
}
