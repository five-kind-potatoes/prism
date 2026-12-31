package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestFindPayer(t *testing.T) {
	people := map[string]employee{
		"emp-1": {ID: 11, No: "emp-1", IsActive: true, TeamID: 3, Team: "마케팅팀", Limits: limits{Budget: 5 * dollar, OnLimit: onLimitDowngrade, LowCostAlias: "low", Employee: dollars(1)}},
		"off":   {ID: 12, No: "off", TeamID: 3},
		"alone": {ID: 13, No: "alone", IsActive: true},
	}
	g := &gateway{findEmployee: func(_ context.Context, id int64, no string) (employee, error) {
		if no == "down" {
			return employee{}, errors.New("DB 고장")
		}
		for _, p := range people {
			if p.ID == id || id == 0 && p.No == no {
				return p, nil
			}
		}
		return employee{}, errNoEmployee
	}}
	base := caller{KeyID: 1, OwnerID: 2, TeamID: 2, Team: "전사 공용", Limits: limits{Budget: 50 * dollar, OnLimit: onLimitBlock, TeamRPM: 300, Service: dollars(9)}}
	for name, tt := range map[string]struct {
		billedTo string
		key      int64 // 직원용 키의 주인
		user     string
		code     string // 거부한 이유
		team     int64  // 돈을 내는 팀
		logged   string // 기록에 남는 사번
	}{
		"운영하는 팀이 내면 직원을 찾지 않는다": {"owner_team", 0, "down", "", 2, "down"},
		"직원의 팀이 낸다":             {billedToUser, 0, "emp-1", "", 3, "emp-1"},
		"사번이 없다":                {billedToUser, 0, "", "employee_required", 2, ""},
		"명단에 없다":                {billedToUser, 0, "ghost", "employee_not_found", 2, "ghost"},
		"사용 중지된 직원":             {billedToUser, 0, "off", "employee_inactive", 2, "off"},
		"팀이 없는 직원":              {billedToUser, 0, "alone", "employee_team_missing", 2, "alone"},
		"확인할 수 없다":              {billedToUser, 0, "down", "employee_check_unavailable", 2, "down"},
		"직원용 키는 적힌 사번을 믿지 않는다":  {"owner_team", 11, "ghost", "", 3, "emp-1"},
		"중지된 직원의 키":             {"owner_team", 12, "emp-1", "employee_inactive", 2, "emp-1"},
	} {
		t.Run(name, func(t *testing.T) {
			e := &requestLog{Caller: base, Prism: prismInfo{User: tt.user}}
			e.Caller.BilledTo, e.Caller.AccountID = tt.billedTo, tt.key
			code := ""
			if failed := g.findPayer(t.Context(), e); failed != nil {
				code = failed.code
			}
			if code != tt.code || e.Caller.TeamID != tt.team || e.Prism.User != tt.logged {
				t.Fatalf("이유 = %q, 팀 = %d, 사번 = %q", code, e.Caller.TeamID, e.Prism.User)
			}
			l := e.Caller.Limits
			if e.Caller.OwnerID != 2 || l.TeamRPM != 300 || l.Service == nil {
				t.Errorf("운영하는 팀의 한도가 바뀌었다: %+v", e.Caller)
			}
			if tt.team == 3 && (l.Budget != 5*dollar || l.OnLimit != onLimitDowngrade || l.LowCostAlias != "low" || *l.Employee != dollar || e.Caller.AccountID != 11) {
				t.Errorf("직원 팀의 예산을 쓰지 않는다: %+v", e.Caller)
			}
		})
	}
}

// hire는 팀에 직원을 한 명 등록한다. testDB가 끝날 때 지운다.
func hire(t *testing.T, b *dbBudget, c caller) (id int64, no string) {
	t.Helper()
	no = "test-" + newRequestID()
	if err := b.db.QueryRow(t.Context(), `INSERT INTO login_accounts (employee_no, name, team_id) VALUES ($1, '시험', $2) RETURNING id`, no, c.TeamID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id, no
}

func accountBook(t *testing.T, b *dbBudget, id int64) (spent, held money) {
	t.Helper()
	if err := b.db.QueryRow(t.Context(), `SELECT (spent_usd * 100000000)::bigint, (held_usd * 100000000)::bigint
		FROM account_budget_months WHERE account_id = $1`, id).Scan(&spent, &held); err != nil {
		t.Fatal(err)
	}
	return spent, held
}

func TestFindEmployeeInDB(t *testing.T) {
	b, c := testDB(t)
	id, no := hire(t, b, c)
	find := findEmployeeInDB(b.db)
	got, err := find(t.Context(), 0, strings.ToUpper(no))
	if err != nil || got.ID != id || got.No != no || !got.IsActive || got.TeamID != c.TeamID || got.Team != c.Team || got.Limits.Employee != nil || got.Limits.Budget == 0 {
		t.Fatalf("직원 = %+v, 오류 = %v", got, err)
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := b.db.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`UPDATE teams SET default_user_limit_usd = 10 WHERE id = $1`, c.TeamID)
	if got, _ = find(t.Context(), id, ""); got.Limits.Employee == nil || *got.Limits.Employee != 10*dollar {
		t.Errorf("팀의 기본 한도 = %v", got.Limits.Employee)
	}
	exec(`UPDATE login_accounts SET monthly_limit_usd = 0, is_active = false WHERE id = $1`, id)
	if got, _ = find(t.Context(), id, ""); *got.Limits.Employee != 0 || got.IsActive {
		t.Errorf("직원의 한도 = %v, 사용 중 = %v", got.Limits.Employee, got.IsActive)
	}
	exec(`UPDATE login_accounts SET suspended_through = '2020-01-01' WHERE id = $1`, id)
	if got, _ = find(t.Context(), id, ""); !got.IsActive {
		t.Error("중지 기간이 끝난 직원이 막혔다")
	}
	if _, err := find(t.Context(), 0, "test-nobody"); !errors.Is(err, errNoEmployee) {
		t.Errorf("없는 직원 = %v", err)
	}
	exec(`UPDATE api_keys SET account_id = $2 WHERE id = $1`, c.KeyID, id)
	exec(`UPDATE services SET billed_to = 'user_team' WHERE id = $1`, c.ServiceID)
	if key, err := findCallerInDB(b.db)(t.Context(), []byte(c.Team[:32])); err != nil || key.AccountID != id || key.BilledTo != billedToUser || key.OwnerID != c.TeamID {
		t.Errorf("키 = %+v, 오류 = %v", key, err)
	}
}

func TestEmployeeLimit(t *testing.T) {
	b, c := testDB(t)
	id, _ := hire(t, b, c)
	otherID, _ := hire(t, b, c)
	c.AccountID, c.Limits.Employee = id, dollars(2)

	// 최대 비용이 한도보다 커도 남은 금액이 있으면 시작한다
	e := entryOf(c)
	h, err := b.reserve(t.Context(), e, 5*dollar, noCap)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.reserve(t.Context(), entryOf(c), dollar, noCap); !errors.Is(err, errOverEmployee) {
		t.Errorf("답변 중인 요청의 예약을 세지 않았다: %v", err)
	}
	if err := b.extend(t.Context(), h, dollar, noCap); err != nil {
		t.Errorf("시작한 요청의 재시도가 막혔다: %v", err)
	}
	settle(t, b, h, e, dollar)
	if spent, held := accountBook(t, b, id); spent != dollar || held != 0 {
		t.Errorf("사용액 = %s, 예약 = %s", spent, held)
	}
	e = entryOf(c)
	if h, err = b.reserve(t.Context(), e, 5*dollar, noCap); err != nil {
		t.Fatalf("1달러가 남았는데 = %v", err)
	}
	settle(t, b, h, e, dollar)
	if _, err := b.reserve(t.Context(), entryOf(c), 1, noCap); !errors.Is(err, errOverEmployee) {
		t.Errorf("다 썼는데 = %v", err)
	}
	if spent, held, _ := book(t, b, c); spent != 2*dollar || held != 0 {
		t.Errorf("거부한 요청이 팀 예산에 남았다: 사용액 = %s, 예약 = %s", spent, held)
	}
	other := c
	other.AccountID = otherID
	if _, err := b.reserve(t.Context(), entryOf(other), dollar, noCap); err != nil {
		t.Errorf("같은 팀의 다른 직원이 막혔다: %v", err)
	}
	c.AccountID, c.Limits.Employee = 0, nil // 운영하는 팀이 내는 서비스는 개인 한도와 관계없다
	if _, err := b.reserve(t.Context(), entryOf(c), dollar, noCap); err != nil {
		t.Error(err)
	}
}

func TestEmployeeLimitZeroBlocksEverything(t *testing.T) {
	b, c := testDB(t)
	c.AccountID, _ = hire(t, b, c)
	c.Limits.Employee = dollars(0)
	if _, err := b.reserve(t.Context(), entryOf(c), 1, noCap); !errors.Is(err, errOverEmployee) {
		t.Errorf("한도가 0인데 = %v", err)
	}
}

// 팀을 옮기거나 서버가 꺼져도 직원이 쓴 금액은 요청 기록과 같다.
func TestEmployeeBookFollowsLogsAndSweep(t *testing.T) {
	b, c := testDB(t)
	c.AccountID, _ = hire(t, b, c)
	if _, err := b.db.Exec(t.Context(), `
		INSERT INTO request_logs (id, team_id, api_key_id, model_alias, is_streaming, status_code, latency_ms, budget_usd, account_id)
		VALUES ($1, $2, $3, 'a', false, 200, 1, 4, $4)`, newRequestID(), c.TeamID, c.KeyID, c.AccountID); err != nil {
		t.Fatal(err)
	}
	gone := entryOf(c)
	if _, err := b.reserve(t.Context(), gone, 2*dollar, noCap); err != nil {
		t.Fatal(err)
	}
	if spent, held := accountBook(t, b, c.AccountID); spent != 4*dollar || held != 2*dollar {
		t.Errorf("이번 달 기록에서 시작한 사용액 = %s, 예약 = %s", spent, held)
	}
	b.db.Exec(t.Context(), `UPDATE budget_holds SET created_at = now() - interval '1 hour' WHERE id = $1`, gone.ID)
	if _, err := b.sweep(t.Context()); err != nil {
		t.Fatal(err)
	}
	var logged money
	b.db.QueryRow(t.Context(), `SELECT (sum(budget_usd) * 100000000)::bigint FROM request_logs WHERE account_id = $1`, c.AccountID).Scan(&logged)
	if spent, held := accountBook(t, b, c.AccountID); spent != 6*dollar || held != 0 || logged != spent {
		t.Errorf("정리 뒤 사용액 = %s, 예약 = %s, 기록 = %s", spent, held, logged)
	}
}

// 세 장부를 함께 잠가도 요청끼리 서로 기다리다 멈추지 않는다.
func TestThreeBooksUnderConcurrency(t *testing.T) {
	b, c := testDB(t)
	id, _ := hire(t, b, c)
	otherID, _ := hire(t, b, c)
	var passed atomic.Int64
	var all sync.WaitGroup
	start := time.Now()
	for i := range 90 {
		all.Go(func() {
			who := c
			who.AccountID = []int64{id, otherID, 0}[i%3]
			e := entryOf(who)
			h, err := b.reserve(t.Context(), e, 3*dollar, noCap)
			if err != nil {
				t.Error(err)
				return
			}
			settle(t, b, h, e, dollar)
			passed.Add(1)
		})
	}
	all.Wait()
	first, _ := accountBook(t, b, id)
	second, _ := accountBook(t, b, otherID)
	if spent, held, logged := book(t, b, c); passed.Load() != 90 || first != 30*dollar || second != 30*dollar || spent != 90*dollar || held != 0 || logged != spent {
		t.Errorf("통과 %d, 직원 %s %s, 팀 %s, 예약 %s", passed.Load(), first, second, spent, held)
	}
	t.Logf("90건에 %s", time.Since(start))
}

func TestEmployeeLimitFailure(t *testing.T) {
	if f := limitFailure(errOverEmployee); f.status != http.StatusPaymentRequired || f.code != "employee_limit_exceeded" {
		t.Errorf("응답 = %+v", f)
	}
}
