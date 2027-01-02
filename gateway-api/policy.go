package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// asker는 어느 팀의 정책을 따를지 정하는 값이다. 직원을 알면 그 직원이 지금 속한 팀, 모르면 TeamID를 쓴다.
type asker struct {
	AccountID  int64
	EmployeeNo string // AccountID를 모를 때만 본다
	TeamID     int64
}

// askerOf는 요청을 보낸 사람이다. 사번 헤더는 직원의 팀이 돈을 내는, 로그인을 확인하는 서비스의 것만 믿는다.
func askerOf(c caller, employeeNo string) asker {
	who := asker{AccountID: c.AccountID, TeamID: c.TeamID}
	if c.AccountID == 0 && c.BilledTo == billedToUser {
		who.EmployeeNo = employeeNo
	}
	return who
}

// policyTeam은 SQL에서 정책을 따를 팀을 찾는 식이다. $1, $2, $3에 asker의 값을 차례로 넣는다.
const policyTeam = `COALESCE((
	SELECT team_id FROM login_accounts WHERE id = $1::bigint OR $1::bigint = 0 AND employee_no = lower($2::text)), $3::bigint)`

// findPolicyAliases는 정책에서 허용한 별칭을 찾는다. 모두 쓸 수 있으면 nil이고, 비어 있으면 하나도 쓸 수 없다. 테스트에서는 가짜를 넣는다.
type findPolicyAliases func(ctx context.Context, who asker) ([]string, error)

// findPolicyAliasesInDB는 요청마다 DB에서 읽는다. 그래서 콘솔에서 정책을 바꾸면 다음 요청부터 적용된다.
func findPolicyAliasesInDB(db *pgxpool.Pool) findPolicyAliases {
	return func(ctx context.Context, who asker) (aliases []string, err error) {
		// 회사에서 막은 모델은 정책에서 골랐어도 쓸 수 없다
		err = db.QueryRow(ctx, `
			SELECT CASE WHEN p.alias_mode = 'chosen' OR EXISTS (SELECT 1 FROM company_policy_aliases)
			       THEN ARRAY(SELECT alias FROM model_aliases m
			                  WHERE NOT EXISTS (SELECT 1 FROM company_policy_aliases c WHERE c.alias = m.alias)
			                    AND (p.alias_mode <> 'chosen' OR EXISTS (
			                         SELECT 1 FROM policy_aliases a WHERE a.policy_id = p.id AND a.alias = m.alias))
			                  ORDER BY alias) END
			FROM policy_line(`+policyTeam+`) line JOIN policies p ON p.id = line.id
			WHERE p.alias_mode <> 'follow'
			ORDER BY line.place LIMIT 1`, who.AccountID, who.EmployeeNo, who.TeamID).Scan(&aliases)
		return aliases, err
	}
}

// applyPolicy는 정책에서 허용한 별칭을 caller에 넣는다. 확인하지 못하면 요청을 보내지 않는다.
func (g *gateway) applyPolicy(ctx context.Context, c *caller, employeeNo string) *failure {
	if g.policyAliases == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	aliases, err := g.policyAliases(ctx, askerOf(*c, employeeNo))
	if err != nil {
		log.Printf("정책 확인 실패: key=%d: %v", c.KeyID, err)
		return &failure{status: http.StatusServiceUnavailable, kind: "server_error", code: "policy_check_unavailable", message: "지금은 정책을 확인할 수 없습니다. 잠시 후 다시 시도하세요"}
	}
	c.PolicyAliases = aliases
	return nil
}

// withPolicy는 질문을 보내지 않는 주소(모델 목록 등)에도 정책을 적용한다.
func (g *gateway) withPolicy(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		c := callerFrom(r.Context())
		if failed := g.applyPolicy(r.Context(), &c, cleanHeaderLabel(r.Header.Get("X-Prism-User"))); failed != nil {
			writeProtocolError(w, r, failed.status, failed.kind, failed.code, failed.message)
			return
		}
		next(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, c)))
	}
}

// policyAllows는 정책에서 허용한 별칭인지 확인한다. prism-auto는 고를 수 있는 두 별칭 중 하나만 허용해도 쓸 수 있다.
func (c caller) policyAllows(alias string) bool {
	if c.PolicyAliases == nil {
		return true
	}
	if alias == autoAlias {
		return slices.Contains(c.PolicyAliases, defaultFastAlias) || slices.Contains(c.PolicyAliases, defaultSmartAlias)
	}
	return slices.Contains(c.PolicyAliases, alias)
}

// refusal은 이 별칭을 쓸 수 없는 까닭이다. 키를 바꿔야 하는지 정책을 바꿔야 하는지 알린다.
func (c caller) refusal(alias string) string {
	if !c.policyAllows(alias) {
		return "정책에서 허용하지 않은 모델입니다: " + alias
	}
	return "이 Prism 키로는 쓸 수 없는 모델입니다: " + alias
}

// chooseAllowed는 chooseAlias와 같지만, 정책에서 두 별칭 중 하나만 허용했으면 라우터에 묻지 않고 그것을 쓴다.
func (g *gateway) chooseAllowed(ctx context.Context, c caller, req chatRequest) routeDecision {
	fast, smart := c.policyAllows(defaultFastAlias), c.policyAllows(defaultSmartAlias)
	switch {
	case fast && !smart:
		return routeDecision{Alias: defaultFastAlias, Picked: defaultFastAlias, Difficulty: "easy", Reason: "policy"}
	case smart && !fast:
		return routeDecision{Alias: defaultSmartAlias, Picked: defaultSmartAlias, Difficulty: "hard", Reason: "policy"}
	}
	return g.chooseAlias(ctx, req)
}

var errLowCostNotAllowed = errors.New("정책에서 허용하지 않은 저비용 모델")

// findLowCost는 예산을 많이 썼을 때 대신 쓸 저비용 모델을 찾는다.
func (g *gateway) findLowCost(ctx context.Context, c caller) (model, error) {
	if !c.policyAllows(c.Limits.LowCostAlias) {
		return model{}, errLowCostNotAllowed
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return g.findModel(ctx, c.Limits.LowCostAlias)
}

// guardUse는 무엇을 검사하는 가드레일인지다. 어느 종류의 정책에서 어느 설정을 볼지 정한다.
type guardUse struct {
	kind, mode string // policies의 kind와, 가드레일을 정한 칸
	isResult   bool   // policy_guardrails에서 결과 검사로 고른 것
}

var (
	forQuestion  = guardUse{"llm", "guard_mode", false}
	forToolInput = guardUse{"mcp", "guard_mode", false}
	forResult    = guardUse{"mcp", "result_mode", true}
)

// policy는 회사 기준에 검사 항목을 더하는 정책의 번호를 찾는 SQL이다. 모든 가드레일을 더하면 0이다.
// 기본 정책의 "전체"는 회사 기준만 따른다는 뜻이라, 고른 가드레일이 없는 기본 정책의 번호가 된다.
func (u guardUse) policy() string {
	return `(
	SELECT CASE WHEN p.` + u.mode + ` = 'chosen' OR p.is_base THEN p.id ELSE 0 END
	FROM policy_line(` + policyTeam + `, '` + u.kind + `') line JOIN policies p ON p.id = line.id
	WHERE p.` + u.mode + ` <> 'follow'
	ORDER BY line.place LIMIT 1)`
}
