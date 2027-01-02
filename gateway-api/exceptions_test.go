package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// 전화번호와 이름은 가리고 금지어는 막는다. 번호는 DB의 guardrail_items.id다.
func exceptionGuards(t *testing.T) guards {
	return makeGuards(t,
		guardrailItem{ID: 1, Name: "전화번호", BuiltIn: "phone", Method: "shape", Action: actMask},
		guardrailItem{ID: 2, Name: "금지어", Method: "word", Values: []string{"인수합병"}, Action: actBlock},
		guardrailItem{ID: 3, Name: "이름", BuiltIn: "name", Method: "shape", Action: actMask},
		guardrailItem{ID: 4, Name: "내선", Method: "word", Values: []string{"010-1234"}, Action: actMask},
		guardrailItem{ID: 5, Name: "팔콘", Method: "word", Values: []string{"팔콘"}, Action: actLog},
	)
}

func TestExceptionsInCheck(t *testing.T) {
	inside, outside := exception{ID: 10, ItemID: 1, Internal: true}, exception{ID: 11, ItemID: 1}
	blocked := exception{ID: 12, ItemID: 2}
	tests := []struct {
		title    string
		found    []exception
		failure  error
		in, want string // want가 비어 있으면 막는다
		used     []int64
		internal bool
	}{
		{"예외 없음", nil, nil, "010-9876-5432", "[전화번호_1]", nil, false},
		{"외부로 승인", []exception{outside}, nil, "010-9876-5432", "010-9876-5432", []int64{11}, false},
		{"사내로 승인", []exception{inside}, nil, "010-9876-5432", "010-9876-5432", []int64{10}, true},
		{"둘 다 있으면 사내", []exception{inside, outside}, nil, "010-9876-5432", "010-9876-5432", []int64{10, 11}, true},
		{"승인한 정보가 없는 질문", []exception{inside}, nil, "안녕", "안녕", nil, false},
		{"막는 항목도 풀림", []exception{blocked}, nil, "인수합병 일정", "인수합병 일정", []int64{12}, false},
		{"승인하지 않은 정보는 가림", []exception{outside}, nil, "박지훈 010-9876-5432", "[이름_1] 010-9876-5432", []int64{11}, false},
		{"승인하지 않은 정보는 막음", []exception{outside}, nil, "인수합병 010-9876-5432", "", nil, false},
		{"겹친 값은 가리고 사내로", []exception{inside}, nil, "010-1234-5678", "[내선_1]-5678", []int64{10}, true},
		{"기록만 하는 항목은 예외가 아님", []exception{{ID: 13, ItemID: 5, Internal: true}}, nil, "팔콘", "팔콘", nil, false},
		{"예외를 읽지 못하면 가림", []exception{outside}, errors.New("DB 고장"), "010-9876-5432", "[전화번호_1]", nil, false},
	}
	for _, tt := range tests {
		t.Run(tt.title, func(t *testing.T) {
			rules, asked := exceptionGuards(t), []string{}
			check := checkWith(func(context.Context, asker) ([]rule, error) { return rules, nil },
				func(context.Context, int64, string) ([]exception, error) { return tt.found, tt.failure }, fakePeople(&asked), nil)
			req, _ := parseChat([]byte(userSays(tt.in)))
			req.AccountID = 7
			m, err := check(t.Context(), &req)
			var stopped errBlocked
			if tt.want == "" {
				if !errors.As(err, &stopped) {
					t.Fatalf("막지 않음: %v %s", err, req.fields["messages"])
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			var messages []struct{ Content string }
			json.Unmarshal(req.fields["messages"], &messages)
			if messages[0].Content != tt.want || !slices.Equal(m.ExceptionIDs, tt.used) || m.InternalOnly != tt.internal {
				t.Errorf("보낸 글 %q, 예외 %v, 사내 %v", messages[0].Content, m.ExceptionIDs, m.InternalOnly)
			}
			if rules[0].Action != actMask || rules[0].exceptions != nil {
				t.Error("다른 요청도 쓰는 원래 항목이 바뀜")
			}
		})
	}
}

// 직원을 모르는 요청은 예외를 찾지 않는다. 직원용 키면 요청에 적힌 사번보다 키의 직원을 믿는다.
func TestExceptionsNeedEmployee(t *testing.T) {
	type who struct {
		id int64
		no string
	}
	var asked []who
	find := func(_ context.Context, id int64, no string) ([]exception, error) {
		asked = append(asked, who{id, no})
		return nil, nil
	}
	for _, req := range []chatRequest{{}, {AccountID: 7, Prism: prismInfo{User: "emp-999"}}, {Prism: prismInfo{User: "emp-001"}}} {
		exceptionGuards(t).withExceptions(t.Context(), &req, find)
	}
	if !slices.Equal(asked, []who{{7, "emp-999"}, {0, "emp-001"}}) {
		t.Errorf("찾은 직원 = %v", asked)
	}
}

// fakeAI는 받은 질문을 적어 두고, 부른 주소에 맞는 형식으로 답한다.
type fakeAI struct {
	*httptest.Server
	got  []string
	fail bool
}

func startAI(t *testing.T) *fakeAI {
	ai := &fakeAI{}
	ai.Server = httptest.NewServer(http.HandlerFunc(ai.answer))
	t.Cleanup(ai.Close)
	return ai
}

func (ai *fakeAI) answer(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	ai.got = append(ai.got, string(body))
	w.Header().Set("Content-Type", "application/json")
	switch {
	case ai.fail:
		w.WriteHeader(http.StatusInternalServerError)
	case strings.HasSuffix(r.URL.Path, "/chat/completions"):
		io.WriteString(w, `{"choices":[{"message":{"role":"assistant","content":"답"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	case strings.HasSuffix(r.URL.Path, "/responses"):
		io.WriteString(w, `{"object":"response","usage":{"input_tokens":1,"output_tokens":1}}`)
	default:
		io.WriteString(w, `{"type":"message","role":"assistant","content":[{"type":"text","text":"답"}],"stop_reason":"end_turn","input_tokens":1,"usage":{"input_tokens":1,"output_tokens":1}}`)
	}
}

// 사내 AI로만 승인한 질문은 어떤 경우에도 외부로 나가지 않아야 한다.
func TestInternalExceptionNeverLeaves(t *testing.T) {
	chat := `{"model":"prism-claude","messages":[{"role":"user","content":"010-9876-5432"}]}`
	auto := strings.Replace(chat, "prism-claude", "prism-auto", 1)
	claude := strings.Replace(chat, `"messages"`, `"max_tokens":10,"messages"`, 1)
	codex := `{"model":"prism-codex","input":"010-9876-5432"}`
	tests := []struct {
		title, path, body string
		internal          bool // 사내로 승인했는지
		change            func(*gateway, *fakeAI)
		aliases           []string
		status            int
		code              string
		inside, outside   int // 사내와 외부 AI가 받은 횟수
	}{
		{"챗봇", "/v1/chat/completions", chat, true, nil, nil, 200, "", 1, 0},
		{"챗봇의 자동 선택", "/v1/chat/completions", auto, true, nil, nil, 200, "", 1, 0},
		{"Claude Code", "/v1/messages", claude, true, nil, nil, 200, "", 1, 0},
		{"Codex", "/v1/responses", codex, true, nil, nil, 200, "", 1, 0},
		{"토큰 수 세기", "/v1/messages/count_tokens", claude, true, nil, nil, 200, "", 0, 0},
		{"부른 모델만 허용한 키", "/v1/chat/completions", chat, true, nil, []string{"prism-claude"}, 200, "", 1, 0},
		{"Claude Code의 부른 모델만 허용한 키", "/v1/messages", claude, true, nil, []string{"prism-claude"}, 200, "", 1, 0},
		{"부른 모델을 못 쓰는 키", "/v1/chat/completions", chat, true, nil, []string{"prism-fast"}, 403, "model_not_allowed", 0, 0},
		{"자동 선택을 못 쓰는 키", "/v1/chat/completions", auto, true, nil, []string{"prism-claude"}, 403, "model_not_allowed", 0, 0},
		{"Claude Code의 부른 모델을 못 쓰는 키", "/v1/messages", claude, true, nil, []string{"prism-fast"}, 403, "model_not_allowed", 0, 0},
		{"지난 답변을 이어 쓰는 Codex", "/v1/responses", strings.Replace(codex, `"input"`, `"previous_response_id":"r1","input"`, 1), true, nil, nil, 400, "unsupported_parameter", 0, 0},
		{"챗봇, 사내 AI 고장", "/v1/chat/completions", chat, true, func(_ *gateway, ai *fakeAI) { ai.fail = true }, nil, 502, "provider_error", 3, 0},
		{"Claude Code, 사내 AI 고장", "/v1/messages", claude, true, func(_ *gateway, ai *fakeAI) { ai.fail = true }, nil, 502, "provider_error", 3, 0},
		{"챗봇, 사내 AI 주소 없음", "/v1/chat/completions", chat, true, func(g *gateway, _ *fakeAI) { delete(g.providers, "local") }, nil, 503, "internal_ai_unavailable", 0, 0},
		{"Codex, 사내 AI 주소 없음", "/v1/responses", codex, true, func(g *gateway, _ *fakeAI) { delete(g.providers, "local") }, nil, 503, "internal_ai_unavailable", 0, 0},
		{"사내 별칭이 외부 모델에 연결됨", "/v1/chat/completions", chat, true, func(g *gateway, _ *fakeAI) {
			g.providers["local"] = g.providers["fake"]
		}, nil, 503, "internal_ai_unavailable", 0, 0},
		{"챗봇, 외부로 승인", "/v1/chat/completions", chat, false, nil, nil, 200, "", 0, 1},
		{"Claude Code, 외부로 승인", "/v1/messages", claude, false, nil, nil, 200, "", 0, 1},
		{"Codex, 외부로 승인", "/v1/responses", codex, false, nil, nil, 200, "", 0, 1},
	}
	for _, tt := range tests {
		t.Run(tt.title, func(t *testing.T) {
			inside, outside := startAI(t), startAI(t)
			rules := exceptionGuards(t)
			var gate *gateway
			_, logs := startNativeGateway(t, outside.answer, nil, func(g *gateway) {
				gate = g
				g.providers["local"] = provider{BaseURL: inside.URL + "/v1", Local: true, Adapter: vllmAdapter}
				find := g.findModel
				g.findModel = func(ctx context.Context, alias string) (model, error) {
					if alias == internalAlias {
						return model{Provider: "local", Name: "gemma"}, nil
					}
					return find(ctx, alias)
				}
				// 대체 모델은 모두 외부에 있다
				g.findFallbacks = func(context.Context, string, string) ([]model, error) {
					return []model{{Provider: "fake", Name: "other"}}, nil
				}
				g.pickAlias = func(context.Context, chatRequest) routeDecision {
					return routeDecision{Alias: "prism-claude", Reason: "test"}
				}
				g.retryWaits = []time.Duration{time.Millisecond, time.Millisecond}
				g.findEmployee = func(context.Context, int64, string) (employee, error) {
					// 예산을 넘으면 외부의 저비용 모델로 바꾸는 팀
					return employee{ID: 7, No: "emp-007", IsActive: true, TeamID: 2, Limits: limits{Budget: 100_00000000, OnLimit: onLimitDowngrade, LowCostAlias: "prism-fast"}}, nil
				}
				g.check = checkWith(func(context.Context, asker) ([]rule, error) { return rules, nil },
					func(context.Context, int64, string) ([]exception, error) {
						return []exception{{ID: 10, ItemID: 1, Internal: tt.internal}}, nil
					}, nil, nil)
				if tt.change != nil {
					tt.change(g, inside)
				}
			})
			// 직원용 키로 부른다
			find := func(context.Context, []byte) (caller, error) {
				return caller{KeyID: 1, TeamID: 2, AccountID: 7, Aliases: tt.aliases}, nil
			}
			handlers := map[string]http.HandlerFunc{"/v1/chat/completions": gate.chat, "/v1/messages": gate.messages, "/v1/messages/count_tokens": gate.countTokens, "/v1/responses": gate.responses}
			w, r := httptest.NewRecorder(), httptest.NewRequest("POST", tt.path, strings.NewReader(tt.body))
			r.Header.Set("Authorization", "Bearer prism-key")
			requireKey(find, handlers[tt.path])(w, r)

			if w.Code != tt.status {
				t.Errorf("응답 = %d %s", w.Code, w.Body)
			}
			if len(inside.got) != tt.inside || len(outside.got) != tt.outside {
				t.Fatalf("사내 %d번, 외부 %d번 보냄: %v", len(inside.got), len(outside.got), outside.got)
			}
			for _, body := range slices.Concat(inside.got, outside.got) {
				if !strings.Contains(body, "010-9876-5432") {
					t.Errorf("승인한 번호를 가림: %s", body)
				}
			}
			if tt.path == "/v1/messages/count_tokens" {
				return
			}
			e := nextLog(t, logs)
			if !slices.Equal(e.ExceptionIDs, []int64{10}) || e.ErrorCode != tt.code {
				t.Errorf("기록 = %+v", e)
			}
			if tt.inside > 0 && (e.Alias != internalAlias || e.Model.Provider != "local" || w.Header().Get("X-Prism-Routed-Alias") != internalAlias) {
				t.Errorf("사내로 보낸 기록 = %+v", e)
			}
		})
	}
}

// 예산의 80%를 넘긴 팀이어도 사내 질문을 외부의 저비용 모델로 바꾸지 않는다.
func TestInternalExceptionIsNotDowngraded(t *testing.T) {
	budget, c := testDB(t)
	ctx := context.Background()
	inside, outside := startAI(t), startAI(t)
	c.Limits = limits{Budget: 1, OnLimit: onLimitDowngrade, LowCostAlias: "prism-fast"}
	local := model{Provider: "local", Name: "gemma", Price: price{Input: 1, Output: 1}}
	g := &gateway{
		providers:  map[string]provider{"local": {BaseURL: inside.URL + "/v1", Local: true, Adapter: vllmAdapter}, "fake": {BaseURL: outside.URL + "/v1", Adapter: defaultOpenAIAdapter}},
		client:     http.DefaultClient,
		findModel:  func(context.Context, string) (model, error) { return model{Provider: "fake", Name: "low"}, nil },
		limits:     noLimits{},
		budget:     budget,
		save:       func(context.Context, requestLog) error { return nil },
		timeout:    time.Second,
		retryWaits: nil,
	}
	g.firstTokenLimit, g.answerLimit = time.Second, time.Second
	req, _ := parseChat([]byte(userSays("010-9876-5432")))
	w := httptest.NewRecorder()
	entry := requestLog{ID: newRequestID(), Caller: c, Alias: internalAlias}
	m := newMask(nil)
	m.InternalOnly = true
	g.answer(&conversation{w: w, r: httptest.NewRequest("POST", "/", nil).WithContext(ctx), req: req, masked: m, entry: &entry, start: time.Now()}, local)
	if w.Code != http.StatusPaymentRequired || len(outside.got) != 0 {
		t.Errorf("응답 %d %s, 외부 %d번", w.Code, w.Body, len(outside.got))
	}
}

func TestFindExceptionsInDB(t *testing.T) {
	budget, c := testDB(t)
	db, ctx := budget.db, context.Background()
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	insert := func(sql string, args ...any) (id int64) {
		t.Helper()
		if err := db.QueryRow(ctx, sql+` RETURNING id`, args...).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	no := "test-" + newRequestID()
	mine := insert(`INSERT INTO login_accounts (employee_no, name, team_id) VALUES ($1, '직원', $2)`, no, c.TeamID)
	other := insert(`INSERT INTO login_accounts (employee_no, name, team_id) VALUES ($1, '다른 직원', $2)`, no+"-2", c.TeamID)
	item := insert(`INSERT INTO guardrail_items (name, category, method, find_values) VALUES ($1, '연락처', 'word', '{단어}')`, no)
	t.Cleanup(func() { db.Exec(ctx, `DELETE FROM guardrail_items WHERE id = $1`, item) })

	// since와 through는 오늘(한국 시각)부터 센 날수다
	add := func(status string, since, through int, sendsTo any) int64 {
		t.Helper()
		id := insert(`
			INSERT INTO security_exceptions (account_id, reason, start_on, end_on, status, since, through, closed_at, sends_to)
			SELECT $1, '시험', today + $3::int, today + $4::int, $2::text,
			       CASE WHEN $2 = 'approved' THEN today + $3::int END, CASE WHEN $2 = 'approved' THEN today + $4::int END,
			       CASE WHEN $2 <> 'pending' THEN now() END, $5::text
			FROM (SELECT (now() AT TIME ZONE 'Asia/Seoul')::date AS today) AS d`, mine, status, since, through, sendsTo)
		exec(`INSERT INTO security_exception_items (exception_id, item_id, item) VALUES ($1, $2, '단어')`, id, item)
		return id
	}
	for _, status := range []string{"pending", "rejected", "canceled"} {
		add(status, 0, 3, nil)
	}
	add("approved", -3, -1, "external") // 어제 끝남
	add("approved", 1, 3, "external")   // 내일 시작
	stopped := add("approved", 0, 3, "external")
	exec(`UPDATE security_exceptions SET stopped_at = now(), stopped_by = '관리자' WHERE id = $1`, stopped)
	gone := add("approved", 0, 3, "external")
	exec(`UPDATE security_exception_items SET item_id = NULL WHERE exception_id = $1`, gone)
	first, last, unset := add("approved", 0, 0, "internal"), add("approved", -2, 0, "external"), add("approved", 0, 2, nil)

	find := findExceptionsInDB(db)
	expect := func(title string, id int64, no string, want ...exception) {
		t.Helper()
		if got, err := find(ctx, id, no); err != nil || !slices.Equal(got, want) {
			t.Errorf("%s: %v %v", title, got, err)
		}
	}
	all := []exception{{first, item, true}, {last, item, false}, {unset, item, true}}
	expect("번호로 찾기", mine, "", all...)
	expect("사번으로 찾기", 0, strings.ToUpper(no), all...)
	expect("다른 직원", other, no)
	expect("없는 사번", 0, "없는 사번")
	exec(`UPDATE login_accounts SET is_active = false WHERE id = $1`, mine)
	expect("중지된 직원", mine, "")

	// 어느 예외로 통과했는지 기록에 남는다
	id := newRequestID()
	if err := insertLog(ctx, db, requestLog{ID: id, Caller: c, Alias: internalAlias, Status: 200, ExceptionIDs: []int64{first}}); err != nil {
		t.Fatal(err)
	}
	var saved []int64
	if err := db.QueryRow(ctx, `SELECT exception_ids FROM request_logs WHERE id = $1`, id).Scan(&saved); err != nil || !slices.Equal(saved, []int64{first}) {
		t.Errorf("기록한 예외 = %v %v", saved, err)
	}

	// 라우터의 판단 근거도 함께 남는다. 답하지 않았으면 점수가 비어 있다
	threshold := 0.6
	judged := routeDecision{Picked: "prism-fast", LearnedAlias: "prism-fast", LearnedScore: 0.75, Threshold: &threshold, Factors: map[string]float64{"물음표": 0.82}, Version: "v1", Took: 12 * time.Millisecond}
	for _, d := range []routeDecision{judged, {Picked: "prism-smart"}} {
		id := newRequestID()
		if err := insertLog(ctx, db, requestLog{ID: id, Caller: c, Alias: d.Picked, Requested: autoAlias, Status: 200, Route: &d}); err != nil {
			t.Fatal(err)
		}
		var score, mark *float64
		var took int
		if err := db.QueryRow(ctx, `SELECT score, (factors->>'물음표')::float8, took_ms FROM route_logs WHERE request_id = $1`, id).Scan(&score, &mark, &took); err != nil {
			t.Fatal(err)
		}
		if d.LearnedAlias == "" && (score != nil || mark != nil) {
			t.Errorf("답하지 않은 라우터의 점수 = %v %v", score, mark)
		}
		if d.LearnedAlias != "" && (score == nil || *score != 0.75 || mark == nil || *mark != 0.82 || took != 12) {
			t.Errorf("기록한 판단 = %v %v %d", score, mark, took)
		}
	}
}
