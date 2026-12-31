package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// billedToUser는 질문한 직원의 팀이 돈을 내는 서비스다. 나머지는 서비스를 운영하는 팀이 낸다.
const billedToUser = "user_team"

// employee는 직원 명단(login_accounts)의 한 명과 그 팀의 예산이다.
type employee struct {
	ID       int64
	No       string // 사번
	IsActive bool
	TeamID   int64 // 팀이 없으면 0
	Team     string
	Limits   limits // 팀의 예산과 초과 방식, 직원의 한도만 채운다
}

var errNoEmployee = errors.New("명단에 없는 직원")

// findEmployee는 직원 번호로 찾고, 번호가 0이면 사번으로 찾는다. 테스트에서는 가짜를 넣는다.
type findEmployee func(ctx context.Context, id int64, no string) (employee, error)

func findEmployeeInDB(db *pgxpool.Pool) findEmployee {
	const query = `
		SELECT a.id, a.employee_no,
		       a.is_active OR COALESCE(a.suspended_through < (now() AT TIME ZONE 'Asia/Seoul')::date, false),
		       COALESCE(t.id, 0), COALESCE(t.name, ''),
		       COALESCE((t.monthly_budget_usd * 100000000)::bigint, 0), COALESCE(t.on_limit, ''), COALESCE(t.low_cost_alias, ''),
		       (COALESCE(a.monthly_limit_usd, t.default_user_limit_usd) * 100000000)::bigint,
		       EXISTS (SELECT 1 FROM org_line(t.id) o JOIN teams up ON up.id = o.id WHERE up.org_budget_usd IS NOT NULL)
		FROM login_accounts a LEFT JOIN teams t ON t.id = a.team_id
		WHERE `
	return func(ctx context.Context, id int64, no string) (e employee, err error) {
		where, value := `a.id = $1`, any(id)
		if id == 0 {
			where, value = `a.employee_no = lower($1)`, no
		}
		err = db.QueryRow(ctx, query+where, value).Scan(&e.ID, &e.No, &e.IsActive, &e.TeamID, &e.Team, &e.Limits.Budget, &e.Limits.OnLimit, &e.Limits.LowCostAlias, &e.Limits.Employee, &e.Limits.HasOrg)
		if errors.Is(err, pgx.ErrNoRows) {
			err = errNoEmployee
		}
		return e, err
	}
}

// findPayer는 질문한 직원의 팀이 돈을 내는 요청이면, 그 팀의 예산과 직원의 한도를 쓰게 바꾼다.
// 분당 한도는 바꾸지 않고 서비스를 운영하는 팀의 것을 쓴다.
func (g *gateway) findPayer(ctx context.Context, e *requestLog) *failure {
	c := &e.Caller
	if c.AccountID == 0 && c.BilledTo != billedToUser {
		return nil
	}
	refuse := func(status int, code, message string) *failure {
		return &failure{status: status, kind: "invalid_request_error", code: code, message: message}
	}
	if c.AccountID == 0 && e.Prism.User == "" {
		return refuse(http.StatusBadRequest, "employee_required", "질문한 직원의 팀이 비용을 내는 서비스입니다. prism.user에 사번을 넣거나 직원용 키를 쓰세요")
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	who, err := g.findEmployee(ctx, c.AccountID, e.Prism.User)
	switch {
	case errors.Is(err, errNoEmployee):
		return refuse(http.StatusForbidden, "employee_not_found", "직원 명단에 없는 사번입니다. 관리자에게 등록을 요청하세요")
	case err != nil:
		log.Printf("직원 확인 실패: id=%s: %v", e.ID, err)
		return &failure{status: http.StatusServiceUnavailable, kind: "server_error", code: "employee_check_unavailable", message: "지금은 직원을 확인할 수 없습니다. 잠시 후 다시 시도하세요"}
	case !who.IsActive:
		return refuse(http.StatusForbidden, "employee_inactive", "사용이 중지된 직원입니다. 관리자에게 문의하세요")
	case who.TeamID == 0:
		return refuse(http.StatusForbidden, "employee_team_missing", "소속 팀이 없어 비용을 낼 곳이 없습니다. 관리자에게 팀을 정해 달라고 요청하세요")
	}
	e.Prism.User = who.No // 직원용 키면 요청에 적힌 사번보다 키의 직원을 믿는다
	c.AccountID, c.TeamID, c.Team = who.ID, who.TeamID, who.Team
	l := &c.Limits
	l.Budget, l.OnLimit, l.LowCostAlias = who.Limits.Budget, who.Limits.OnLimit, who.Limits.LowCostAlias
	l.Employee, l.HasOrg = who.Limits.Employee, who.Limits.HasOrg
	return nil
}
