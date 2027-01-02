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

	load, find := loadRulesInDB(db), findPolicyAliasesInDB(db)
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
