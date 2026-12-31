package main

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
)

// orgOf는 조직 전체 예산을 정한 본부를 만들고, 팀들을 그 아래에 둔다.
func orgOf(t *testing.T, b *dbBudget, budget money, members ...*caller) (id int64) {
	t.Helper()
	ctx := context.Background() // 정리할 때는 t.Context()가 이미 끝나 있다
	if err := b.db.QueryRow(ctx, `INSERT INTO teams (name, org_budget_usd) VALUES ($1, $2::numeric) RETURNING id`, "test-org-"+newRequestID(), budget.String()).Scan(&id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := b.db.Exec(ctx, `UPDATE teams SET parent_id = NULL WHERE parent_id = $1`, id); err != nil {
			t.Error(err)
		}
		if _, err := b.db.Exec(ctx, `DELETE FROM budget_alerts WHERE team_id = $1`, id); err != nil {
			t.Error(err)
		}
		if _, err := b.db.Exec(ctx, `DELETE FROM teams WHERE id = $1`, id); err != nil {
			t.Error(err)
		}
	})
	for _, c := range members {
		if _, err := b.db.Exec(ctx, `UPDATE teams SET parent_id = $1 WHERE id = $2`, id, c.TeamID); err != nil {
			t.Fatal(err)
		}
		c.Limits.HasOrg = true
	}
	return id
}

func TestOrgBudgetCountsEveryTeamBelow(t *testing.T) {
	b, one := testDB(t)
	_, two := testDB(t)
	division := orgOf(t, b, 5*dollar, &one, &two)
	company := orgOf(t, b, 100*dollar)
	if _, err := b.db.Exec(t.Context(), `UPDATE teams SET parent_id = $1 WHERE id = $2`, company, division); err != nil {
		t.Fatal(err)
	}

	e := entryOf(one)
	h, err := b.reserve(t.Context(), e, 4*dollar, 50*dollar)
	if err != nil {
		t.Fatal(err)
	}
	// 다른 팀은 자기 예산이 남아도 본부 예산을 넘으면 막힌다. 알림만 받는 팀도 같다
	if _, err := b.reserve(t.Context(), entryOf(two), 2*dollar, noCap); !errors.Is(err, errOverOrg) {
		t.Fatalf("본부 예산을 넘었는데 = %v", err)
	}
	if err := b.extend(t.Context(), h, 2*dollar, noCap); !errors.Is(err, errOverOrg) {
		t.Fatalf("예약을 늘려 넘었는데 = %v", err)
	}
	settle(t, b, h, e, dollar) // 실제로는 1달러만 썼다
	ok, err := b.reserve(t.Context(), entryOf(two), 2*dollar, 50*dollar)
	if err != nil {
		t.Fatalf("정산한 뒤에도 막힘: %v", err)
	}
	b.settle(t.Context(), ok, 0, nil)
	if _, held, _ := book(t, b, two); held != 0 {
		t.Errorf("거부한 예약이 남음: %s", held)
	}

	// 본부가 넉넉해도 그 위의 회사 예산을 넘으면 막힌다
	b.db.Exec(t.Context(), `UPDATE teams SET org_budget_usd = NULL WHERE id = $1`, division)
	b.db.Exec(t.Context(), `UPDATE teams SET org_budget_usd = 1 WHERE id = $1`, company)
	if _, err := b.reserve(t.Context(), entryOf(two), 1, noCap); !errors.Is(err, errOverOrg) {
		t.Errorf("회사 예산을 넘었는데 = %v", err)
	}
}

func TestOrgBudgetHoldsUnderConcurrency(t *testing.T) {
	b, one := testDB(t)
	other, two := testDB(t) // 다른 서버
	orgOf(t, b, 10*dollar, &one, &two)
	var passed atomic.Int64
	var all sync.WaitGroup
	for i := range 60 {
		all.Go(func() {
			server, c := b, one
			if i%2 == 0 {
				server, c = other, two
			}
			switch _, err := server.reserve(t.Context(), entryOf(c), 3*dollar, noCap); {
			case err == nil:
				passed.Add(1)
			case !errors.Is(err, errOverOrg):
				t.Error(err)
			}
		})
	}
	all.Wait()
	if passed.Load() != 3 {
		t.Errorf("10달러에 3달러짜리가 %d건 통과", passed.Load())
	}
}

func TestOrgBudgetAlertsOnce(t *testing.T) {
	b, one := testDB(t)
	other, two := testDB(t) // 다른 서버
	division := orgOf(t, b, 10*dollar, &one, &two)
	company := orgOf(t, b, 100*dollar)
	if _, err := b.db.Exec(t.Context(), `UPDATE teams SET parent_id = $1 WHERE id = $2`, company, division); err != nil {
		t.Fatal(err)
	}
	alerts := func(org int64) (n int) {
		if err := b.db.QueryRow(t.Context(), `SELECT count(*) FROM budget_alerts WHERE team_id = $1 AND is_org`, org).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	use := func(server *dbBudget, c caller, amount money) {
		t.Helper()
		e := entryOf(c)
		h, err := server.reserve(t.Context(), e, amount, noCap)
		if err != nil {
			t.Fatal(err)
		}
		settle(t, server, h, e, amount)
	}
	// 한 팀이 4달러씩 썼을 때는 두 팀을 합쳐야 80%가 된다
	for i, want := range []int{0, 1, 1} {
		server, c := b, one
		if i == 1 {
			server, c = other, two
		}
		use(server, c, []money{4, 4, 1}[i]*dollar)
		if got := alerts(division); got != want {
			t.Errorf("%d번째 뒤 본부 알림 = %d, 기대값 %d", i+1, got, want)
		}
	}
	if got := alerts(company); got != 0 {
		t.Errorf("9%%만 쓴 회사의 알림 = %d", got)
	}
	// 예산을 바꾸면 새 예산으로 다시 알린다
	b.db.Exec(t.Context(), `UPDATE teams SET org_budget_usd = 11 WHERE id = $1`, division)
	use(b, one, 0)
	if got := alerts(division); got != 2 {
		t.Errorf("예산을 바꾼 뒤 알림 = %d, 기대값 2", got)
	}
}

func TestFindCallerKnowsOrgBudget(t *testing.T) {
	b, c := testDB(t)
	find := func() bool {
		found, err := findCallerInDB(b.db)(t.Context(), []byte(c.Team[:32]))
		if err != nil {
			t.Fatal(err)
		}
		return found.Limits.HasOrg
	}
	if find() {
		t.Error("위 조직이 없는데 확인하려고 함")
	}
	orgOf(t, b, dollar, &c)
	if !find() {
		t.Error("위 조직의 예산을 모름")
	}
	id, _ := hire(t, b, c)
	if who, err := findEmployeeInDB(b.db)(t.Context(), id, ""); err != nil || !who.Limits.HasOrg {
		t.Errorf("직원의 팀에서 위 조직의 예산을 모름: %+v %v", who, err)
	}
	if !(limits{HasOrg: true}).hasCap() {
		t.Error("최대 비용을 모르는 요청을 받음")
	}
	if f := limitFailure(errOverOrg); f.status != http.StatusPaymentRequired || f.code != "org_budget_exceeded" {
		t.Errorf("오류 = %+v", f)
	}
}
