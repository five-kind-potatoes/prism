package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// DB에 저장한 정책을 정해진 순서로 따르고, 바꾸면 바로 다음 요청부터 적용하는지 확인한다.
func TestPolicyInDB(t *testing.T) {
	b, c := testDB(t)
	db, ctx := b.db, context.Background()
	account, no := hire(t, b, c)
	name := "t-" + newRequestID()[:12]
	add := func(sql string, args ...any) (id int64) {
		t.Helper()
		if err := db.QueryRow(ctx, sql+` RETURNING id`, args...).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	rail := add(`INSERT INTO guardrails (name) VALUES ($1)`, name)
	item := add(`INSERT INTO guardrail_items (name, method, find_values) VALUES ($1, 'word', '{시험단어}')`, name)
	exec(`INSERT INTO guardrail_members VALUES ($1, $2, 1, 'block')`, rail, item)
	policy := add(`INSERT INTO policies (name, team_id, is_on, guard_mode, alias_mode) VALUES ($1, $2, true, 'chosen', 'chosen')`, name, c.TeamID)
	t.Cleanup(func() {
		db.Exec(ctx, `DELETE FROM policies WHERE name LIKE $1 || '%'`, name)
		db.Exec(ctx, `DELETE FROM guardrails WHERE id = $1`, rail)
		db.Exec(ctx, `DELETE FROM guardrail_items WHERE id = $1`, item)
	})
	exec(`INSERT INTO policy_guardrails VALUES ($1, $2)`, policy, rail)
	exec(`INSERT INTO policy_aliases VALUES ($1, 'prism-fast')`, policy)

	// 기본 제공 항목은 정책에서 고른 팀만 검사하게 해서, 정책이 더하는 것만 본다
	exec(`INSERT INTO company_policy_items SELECT id, 'team' FROM guardrail_items`)
	company := func(sql string, args ...any) {
		t.Helper()
		exec(sql, args...)
		exec(`UPDATE company_policy SET version = version + 1`)
	}
	company(`SELECT 1`)
	t.Cleanup(func() {
		db.Exec(ctx, `DELETE FROM company_policy_items`)
		db.Exec(ctx, `DELETE FROM company_policy_aliases`)
		db.Exec(ctx, `UPDATE company_policy SET version = version + 1`)
	})

	load, find := loadRulesInDB(db, forQuestion), findPolicyAliasesInDB(db)
	check := func(what string, who asker, onlyMine bool, want ...string) {
		t.Helper()
		rules, err := load(ctx, who)
		if err != nil {
			t.Fatal(err)
		}
		if got := len(rules) == 1 && rules[0].Kind == name; got != onlyMine {
			t.Errorf("%s: 검사 항목 %d개, 고른 가드레일만 쓰는지 = %v", what, len(rules), got)
		}
		if aliases, err := find(ctx, who); err != nil || !slices.Equal(aliases, want) {
			t.Errorf("%s: 별칭 = %v, 오류 = %v", what, aliases, err)
		}
	}
	check("팀", asker{TeamID: c.TeamID}, true, "prism-fast")
	check("다른 팀의 키를 쓴 직원", asker{AccountID: account}, true, "prism-fast")
	check("사번만 아는 직원", asker{EmployeeNo: strings.ToUpper(no)}, true, "prism-fast")
	check("정책이 없는 팀", asker{}, false)

	first := add(`INSERT INTO policies (name, is_on, is_first, alias_mode) VALUES ($1 || '-2', true, true, 'chosen')`, name)
	exec(`INSERT INTO policy_aliases VALUES ($1, 'prism-fake')`, first)
	check("우선 적용 정책이 모델만 정함", asker{TeamID: c.TeamID}, true, "prism-fake")
	exec(`UPDATE policies SET is_first = false, version = version + 1 WHERE id = $1`, first)
	check("팀 정책이 먼저", asker{TeamID: c.TeamID}, true, "prism-fast")
	exec(`UPDATE policies SET is_on = false, version = version + 1 WHERE id = $1`, policy)
	check("팀 정책을 끔", asker{TeamID: c.TeamID}, false, "prism-fake")

	company(`DELETE FROM company_policy_items WHERE item_id = $1`, item)
	check("회사 기준이면 정책이 없어도 검사", asker{}, true, "prism-fake")
	company(`INSERT INTO company_policy_items VALUES ($1, 'out')`, item)
	exec(`UPDATE policies SET is_on = true, version = version + 1 WHERE id = $1`, policy)
	check("회사 기준에서 빼면 정책에서 골라도 검사하지 않음", asker{TeamID: c.TeamID}, false, "prism-fast")
	company(`INSERT INTO company_policy_aliases VALUES ('prism-fast')`)
	check("회사에서 막은 모델만 고른 팀", asker{TeamID: c.TeamID}, false)
	if aliases, err := find(ctx, asker{TeamID: c.TeamID}); err != nil || aliases == nil || (caller{PolicyAliases: aliases}).policyAllows("prism-fast") {
		t.Errorf("쓸 수 있는 모델이 없어야 함: %v, %v", aliases, err)
	}
	exec(`UPDATE policies SET is_on = false WHERE id = ANY($1)`, []int64{policy, first})
	if aliases, err := find(ctx, asker{}); err != nil || len(aliases) == 0 || slices.Contains(aliases, "prism-fast") {
		t.Errorf("막은 모델만 빠져야 함: %v, %v", aliases, err)
	}
}

func TestPolicyLimitsModels(t *testing.T) {
	var asked int
	var called []string
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model string `json:"model"`
		}
		json.NewDecoder(r.Body).Decode(&body)
		called = append(called, body.Model)
		writeJSON(w, 200, map[string]any{"choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "답변"}}}})
	}))
	defer llm.Close()
	tests := []struct {
		name      string
		allowed   []string
		failure   error
		alias     string
		status    int
		model     string // 실제로 부른 모델
		wantAsked int    // 라우터에 물은 횟수
		message   string
	}{
		{"정책이 모두 허용", nil, nil, autoAlias, 200, "prism-smart", 1, ""},
		{"베이직만 허용하면 라우터에 묻지 않음", []string{"prism-fast"}, nil, autoAlias, 200, "prism-fast", 0, ""},
		{"프리미엄만", []string{"prism-smart"}, nil, autoAlias, 200, "prism-smart", 0, ""},
		{"둘 다면 라우터가 고름", []string{"prism-fast", "prism-smart"}, nil, autoAlias, 200, "prism-smart", 1, ""},
		{"허용하지 않은 모델", []string{"prism-fast"}, nil, "prism-smart", 403, "", 0, "정책에서 허용하지 않은"},
		{"둘 다 허용하지 않음", []string{"other"}, nil, autoAlias, 403, "", 0, "정책에서 허용하지 않은"},
		{"정책을 읽지 못함", nil, errors.New("DB 고장"), "prism-fast", 503, "", 0, "정책을 확인할 수 없습니다"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			asked, called = 0, nil
			g := &gateway{
				providers:     map[string]provider{"fake": {BaseURL: llm.URL}},
				client:        llm.Client(),
				findModel:     func(_ context.Context, alias string) (model, error) { return model{Provider: "fake", Name: alias}, nil },
				findFallbacks: func(context.Context, string, string) ([]model, error) { return nil, nil },
				findKey:       func(context.Context, string) (string, error) { return "", nil },
				check:         checkFixed,
				policyAliases: func(_ context.Context, who asker) ([]string, error) {
					if who.TeamID != 1 {
						t.Errorf("정책을 찾은 팀 = %+v", who)
					}
					return tt.allowed, tt.failure
				},
				pickAlias:   func(context.Context, chatRequest) routeDecision { asked++; return routeDecision{Alias: "prism-smart"} },
				limits:      noopLimiter{},
				budget:      noopBudget{},
				save:        func(context.Context, requestLog) error { return nil },
				timeout:     5 * time.Second,
				answerLimit: 5 * time.Second,
			}
			req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"`+tt.alias+`","messages":[{"role":"user","content":"안녕"}]}`))
			w := httptest.NewRecorder()
			g.chat(w, req.WithContext(context.WithValue(req.Context(), callerKey{}, caller{TeamID: 1, KeyID: 1})))
			if w.Code != tt.status || asked != tt.wantAsked || !strings.Contains(w.Body.String(), tt.message) {
				t.Errorf("상태 %d, 라우터 %d번: %s", w.Code, asked, w.Body)
			}
			if got := strings.Join(called, ","); got != tt.model {
				t.Errorf("부른 모델 = %q", got)
			}
		})
	}
}

func TestPolicyOnModelListAndLowCost(t *testing.T) {
	all := []string{"other", "prism-fast", "prism-smart"}
	for _, tt := range []struct{ allowed, want []string }{
		{nil, []string{autoAlias, "other", "prism-fast", "prism-smart"}},
		{[]string{"prism-fast"}, []string{autoAlias, "prism-fast"}},
		{[]string{"other"}, []string{"other"}},
	} {
		if got := usableAliases(caller{PolicyAliases: tt.allowed}, all); !slices.Equal(got, tt.want) {
			t.Errorf("정책 %v의 목록 = %v", tt.allowed, got)
		}
	}
	g := &gateway{findModel: func(_ context.Context, alias string) (model, error) { return model{Name: alias}, nil }}
	c := caller{PolicyAliases: []string{"prism-smart"}, Limits: limits{LowCostAlias: "prism-fast"}}
	if _, err := g.findLowCost(t.Context(), c); !errors.Is(err, errLowCostNotAllowed) {
		t.Errorf("정책에 없는 저비용 모델로 바꾼다: %v", err)
	}
	// 개발 도구가 정책에 없는 모델을 요청해도 허용한 모델로만 보낸다
	c = caller{PolicyAliases: []string{"prism-fast"}}
	if alias, routed, _ := g.resolveNativeAlias(t.Context(), c, "claude-x", chatRequest{}); alias != "prism-fast" || !routed {
		t.Errorf("개발 도구의 별칭 = %q, %v", alias, routed)
	}
}

// 회사 기준에서 허용한 MCP 도구 안에서만 권한이 적용되는지 확인한다.
func TestCompanyLimitsMCPTools(t *testing.T) {
	b, c := testDB(t)
	db, ctx := b.db, context.Background()
	name := "t-" + newRequestID()[:12]
	var id int64
	if err := db.QueryRow(ctx, `INSERT INTO mcp_servers (name, display_name, url) VALUES ($1, $1, 'http://x') RETURNING id`, name).Scan(&id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Exec(ctx, `DELETE FROM mcp_servers WHERE id = $1`, id) })
	if _, err := db.Exec(ctx, `INSERT INTO mcp_permissions (server_id) VALUES ($1)`, id); err != nil {
		t.Fatal(err)
	}
	list := listMCPServersInDB(db, nil)
	check := func(what string, want ...string) {
		t.Helper()
		servers, err := list(ctx, c, "")
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, s := range servers {
			for _, tool := range []string{"read", "write"} {
				if s.Server.ID == id && canCallMCPTool(s.Policy, tool) {
					got = append(got, tool)
				}
			}
		}
		if !slices.Equal(got, want) {
			t.Errorf("%s: %v", what, got)
		}
	}
	check("제한 없음", "read", "write")
	for _, tt := range []struct {
		what  string
		tools []string
		want  []string
	}{{"읽기만 허용", []string{"read"}, []string{"read"}}, {"뺀 서버", []string{}, nil}} {
		if _, err := db.Exec(ctx, `INSERT INTO company_policy_servers VALUES ($1, $2) ON CONFLICT (server_id) DO UPDATE SET tools = $2`, id, tt.tools); err != nil {
			t.Fatal(err)
		}
		check(tt.what, tt.want...)
	}

	// 회사에서 읽기만 허용했으면 팀 정책에서 쓰기까지 골라도 읽기만 쓴다
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { db.Exec(ctx, `DELETE FROM policies WHERE name = $1`, name) })
	exec(`UPDATE company_policy_servers SET tools = '{read}' WHERE server_id = $1`, id)
	exec(`INSERT INTO policies (kind, name, team_id, is_on, tool_mode) VALUES ('mcp', $1, $2, true, 'chosen')`, name, c.TeamID)
	check("정책에서 아무 도구도 고르지 않음")
	exec(`INSERT INTO policy_tools SELECT id, $2, '{read,write}' FROM policies WHERE name = $1`, name, id)
	check("정책이 회사보다 넓음", "read")
	exec(`DELETE FROM company_policy_servers WHERE server_id = $1`, id)
	exec(`UPDATE policy_tools SET tools = '{write}' WHERE server_id = $1`, id)
	check("정책에서 쓰기만 고름", "write")
	exec(`UPDATE policies SET tool_mode = 'all' WHERE name = $1`, name)
	check("정책에서 모두 허용", "read", "write")
}

// 입력과 결과에 정책마다 다른 가드레일을 더하고, LLM 정책의 것은 쓰지 않는다.
func TestMCPPolicyGuards(t *testing.T) {
	b, c := testDB(t)
	db, ctx := b.db, context.Background()
	name := "t-" + newRequestID()[:12]
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		for _, table := range []string{"policies", "guardrails", "guardrail_items"} {
			db.Exec(ctx, `DELETE FROM `+table+` WHERE name LIKE $1 || '%'`, name)
		}
		db.Exec(ctx, `DELETE FROM company_policy_items`)
		db.Exec(ctx, `UPDATE company_policy SET version = version + 1`)
	})
	for _, kind := range []string{"질문", "입력", "결과"} {
		exec(`INSERT INTO guardrails (name) VALUES ($1)`, name+kind)
		exec(`INSERT INTO guardrail_items (name, method, find_values) VALUES ($1, 'word', '{시험단어}')`, name+kind)
		exec(`INSERT INTO guardrail_members SELECT g.id, i.id, 1, 'block' FROM guardrails g, guardrail_items i WHERE g.name = $1 AND i.name = $1`, name+kind)
	}
	exec(`INSERT INTO company_policy_items SELECT id, 'team' FROM guardrail_items`)
	exec(`UPDATE company_policy SET version = version + 1`)
	exec(`INSERT INTO policies (name, team_id, is_on, guard_mode) VALUES ($1, $2, true, 'chosen')`, name, c.TeamID)
	exec(`INSERT INTO policies (kind, name, team_id, is_on, guard_mode, result_mode) VALUES ('mcp', $1, $2, true, 'chosen', 'chosen')`, name, c.TeamID)
	exec(`INSERT INTO policy_guardrails (policy_id, guardrail_id, is_result)
		SELECT p.id, g.id, g.name LIKE '%결과' FROM policies p, guardrails g
		WHERE p.name = $1 AND g.name LIKE $1 || '%' AND (p.kind = 'llm') = (g.name LIKE '%질문')`, name)
	for kind, use := range map[string]guardUse{"질문": forQuestion, "입력": forToolInput, "결과": forResult} {
		rules, err := loadRulesInDB(db, use)(ctx, asker{TeamID: c.TeamID})
		if err != nil || len(rules) != 1 || rules[0].Kind != name+kind {
			t.Errorf("%s: %+v, %v", kind, rules, err)
		}
	}
}
