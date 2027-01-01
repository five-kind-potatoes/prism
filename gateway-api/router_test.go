package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAutoRoutingEasyAndHard(t *testing.T) {
	fastModel := model{Provider: "fake", Name: "fast-model", Price: price{Input: 0.1, Output: 0.5}}
	smartModel := model{Provider: "fake", Name: "smart-model", Price: price{Input: 3.0, Output: 15.0}}

	var receivedQuery string
	routerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload routePayload
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		receivedQuery = payload.Query
		if strings.Contains(payload.Query, "데드락") {
			writeJSON(w, http.StatusOK, map[string]any{
				"alias":      "prism-smart",
				"difficulty": "hard",
				"p_fast":     0.12,
				"reason":     "embedding_router",
			})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"alias":      "prism-fast",
			"difficulty": "easy",
			"p_fast":     0.91,
			"reason":     "embedding_router",
		})
	}))
	defer routerSrv.Close()

	var calledModels []string
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model string `json:"model"`
		}
		json.NewDecoder(r.Body).Decode(&body)
		calledModels = append(calledModels, body.Model)
		writeJSON(w, http.StatusOK, map[string]any{
			"id":      "chatcmpl-test",
			"model":   body.Model,
			"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": "답변"}, "finish_reason": "stop"}},
			"usage":   map[string]any{"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
		})
	}))
	defer llmSrv.Close()

	var logs []requestLog
	g := &gateway{
		providers: map[string]provider{"fake": {BaseURL: llmSrv.URL}},
		client:    llmSrv.Client(),
		findModel: func(_ context.Context, alias string) (model, error) {
			switch alias {
			case "prism-fast":
				return fastModel, nil
			case "prism-smart":
				return smartModel, nil
			default:
				return model{}, errModelNotFound
			}
		},
		findFallbacks: func(_ context.Context, _, _ string) ([]model, error) { return nil, nil },
		findKey:       func(_ context.Context, _ string) (string, error) { return "", nil },
		check:         checkFixed,
		pickAlias:     newHTTPRouter(routerSrv.URL, "prism-smart", 200*time.Millisecond, routerSrv.Client()),
		limits:        noopLimiter{},
		budget:        noopBudget{},
		save:          func(_ context.Context, e requestLog) error { logs = append(logs, e); return nil },
		timeout:       5 * time.Second,
		answerLimit:   5 * time.Second,
	}

	callAuto := func(question string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]any{
			"model":    "prism-auto",
			"messages": []any{map[string]any{"role": "user", "content": question}},
		})
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(string(body)))
		req = req.WithContext(context.WithValue(req.Context(), callerKey{}, caller{TeamID: 1, KeyID: 1, Team: "t", Service: "s"}))
		rec := httptest.NewRecorder()
		g.chat(rec, req)
		return rec
	}

	// 1. 쉬운 질문 + 전화번호 포함 -> 라우터에는 마스킹된 텍스트가 전달되고 prism-fast 선택
	rec1 := callAuto("010-1234-5678로 연차 안내 문자 써줘")
	if rec1.Code != http.StatusOK {
		t.Fatalf("쉬운 질문 실패: status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	if strings.Contains(receivedQuery, "010-1234-5678") || !strings.Contains(receivedQuery, "[전화번호_1]") {
		t.Fatalf("라우터에 마스킹되지 않은 번호가 전달됨: %q", receivedQuery)
	}
	if got := rec1.Header().Get("X-Prism-Routed-Alias"); got != "prism-fast" {
		t.Fatalf("예상 별칭 prism-fast, 실제 %q", got)
	}

	// 2. 어려운 질문 -> prism-smart 선택
	rec2 := callAuto("PostgreSQL 트랜잭션 데드락 원인 분석해줘")
	if rec2.Code != http.StatusOK {
		t.Fatalf("어려운 질문 실패: status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	if got := rec2.Header().Get("X-Prism-Routed-Alias"); got != "prism-smart" {
		t.Fatalf("예상 별칭 prism-smart, 실제 %q", got)
	}

	if len(calledModels) != 2 || calledModels[0] != "fast-model" || calledModels[1] != "smart-model" {
		t.Fatalf("호출된 실제 모델이 다름: %v", calledModels)
	}
	if len(logs) != 2 || logs[0].Alias != "prism-fast" || logs[1].Alias != "prism-smart" {
		t.Fatalf("기록된 별칭이 다름: %+v", logs)
	}
	for _, e := range logs {
		if e.Requested != "prism-auto" || e.RouteReason != "embedding_router" {
			t.Errorf("라우터의 판단이 기록되지 않음: 요청한 별칭 %q, 이유 %q", e.Requested, e.RouteReason)
		}
	}
}

func TestAutoRoutingFallsBackToSmartWhenRouterFails(t *testing.T) {
	smartModel := model{Provider: "fake", Name: "smart-model", Price: price{Input: 3.0, Output: 15.0}}

	slowRouter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(150 * time.Millisecond)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer slowRouter.Close()

	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"id":      "chatcmpl-fb",
			"model":   "smart-model",
			"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": "안전 폴백"}, "finish_reason": "stop"}},
		})
	}))
	defer llmSrv.Close()

	var logged requestLog
	g := &gateway{
		providers:     map[string]provider{"fake": {BaseURL: llmSrv.URL}},
		client:        llmSrv.Client(),
		findModel:     func(_ context.Context, alias string) (model, error) {
			if alias == "prism-smart" {
				return smartModel, nil
			}
			return model{}, errModelNotFound
		},
		findFallbacks: func(_ context.Context, _, _ string) ([]model, error) { return nil, nil },
		findKey:       func(_ context.Context, _ string) (string, error) { return "", nil },
		check:         checkFixed,
		pickAlias:     newHTTPRouter(slowRouter.URL, "prism-smart", 30*time.Millisecond, slowRouter.Client()),
		limits:        noopLimiter{},
		budget:        noopBudget{},
		save:          func(_ context.Context, e requestLog) error { logged = e; return nil },
		timeout:       5 * time.Second,
		answerLimit:   5 * time.Second,
	}

	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"prism-auto","messages":[{"role":"user","content":"안녕"}]}`))
	req = req.WithContext(context.WithValue(req.Context(), callerKey{}, caller{TeamID: 1, KeyID: 1, Team: "t", Service: "s"}))
	rec := httptest.NewRecorder()
	g.chat(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("라우터 타임아웃 시 폴백 실패: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if got := rec.Header().Get("X-Prism-Routed-Alias"); got != "prism-smart" {
		t.Fatalf("폴백 별칭은 prism-smart여야 함, 실제 %q", got)
	}
	if got := rec.Header().Get("X-Prism-Route-Reason"); got != "router_timeout" {
		t.Fatalf("폴백 사유는 router_timeout이어야 함, 실제 %q", got)
	}
	if logged.Requested != "prism-auto" || logged.Alias != "prism-smart" || logged.RouteReason != "router_timeout" {
		t.Errorf("폴백이 기록되지 않음: %+v", logged)
	}
	if logged.Route == nil || logged.Route.Picked != "prism-smart" || logged.Route.Took < 30*time.Millisecond {
		t.Errorf("판단에 걸린 시간이 기록되지 않음: %+v", logged.Route)
	}
}

type noopLimiter struct{}

func (noopLimiter) take(context.Context, caller, int64) (*ticket, error) { return nil, nil }
func (noopLimiter) finish(context.Context, *ticket, int64)               {}

type noopBudget struct{}

func (noopBudget) reserve(context.Context, *requestLog, money, money) (*hold, error) {
	return nil, nil
}
func (noopBudget) extend(context.Context, *hold, money, money) error { return nil }
func (noopBudget) settle(context.Context, *hold, money, *requestLog) {}

func TestRecordOnlyAlwaysUsesSmart(t *testing.T) {
	answer := `{"alias":"prism-fast","difficulty":"easy","p_fast":0.9,"reason":"embedding_router","learned_alias":"prism-smart","learned_score":-0.2}`
	status := http.StatusOK
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		w.Write([]byte(answer))
	}))
	defer srv.Close()
	t.Setenv("ROUTER_URL", srv.URL)

	pick := func(recordOnly string) routeDecision {
		t.Setenv("ROUTER_RECORD_ONLY", recordOnly)
		return newHTTPRouterFromEnv()(context.Background(), chatRequest{})
	}

	// 기록만: 학습한 라우터의 판단이 이유에 남고 항상 고성능으로 보낸다
	d := pick("true")
	if d.Alias != "prism-smart" || d.Reason != "record_only_smart" || d.Judged != "prism-fast" || d.LearnedScore != -0.2 {
		t.Fatalf("기록만 할 때의 판단이 다름: %+v", d)
	}
	answer = strings.Replace(answer, `"learned_alias":"prism-smart"`, `"learned_alias":"prism-fast"`, 1)
	if d := pick("true"); d.Alias != "prism-smart" || d.Reason != "record_only_fast" {
		t.Fatalf("저비용으로 판단해도 고성능으로 보내야 함: %+v", d)
	}

	// 꺼져 있으면 지금처럼 라우터의 선택을 따른다
	for _, off := range []string{"", "false"} {
		if d := pick(off); d.Alias != "prism-fast" || d.Reason != "embedding_router" {
			t.Fatalf("ROUTER_RECORD_ONLY=%q일 때 기존 동작이 바뀜: %+v", off, d)
		}
	}

	// 라우터가 고장 나도 고성능으로 보내고 고장을 기록한다
	status = http.StatusInternalServerError
	if d := pick("true"); d.Alias != "prism-smart" || d.Reason != "router_fallback" {
		t.Fatalf("고장 났을 때의 판단이 다름: %+v", d)
	}
}

func TestUseLearnedFollowsLearnedJudgement(t *testing.T) {
	reason, learned := "embedding_router", "prism-fast"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"alias": "prism-smart", "difficulty": "hard", "p_fast": 0.1, "reason": reason, "learned_alias": learned, "learned_score": 0.2})
	}))
	defer srv.Close()
	t.Setenv("ROUTER_URL", srv.URL)
	t.Setenv("ROUTER_USE_LEARNED", "true")
	t.Setenv("ROUTER_RECORD_ONLY", "")
	pick := func() routeDecision { return newHTTPRouterFromEnv()(context.Background(), chatRequest{}) }

	if d := pick(); d.Alias != "prism-fast" || d.Reason != "learned_router" || d.Difficulty != "easy" {
		t.Fatalf("학습한 라우터의 판단을 따라야 함: %+v", d)
	}
	for _, r := range []string{"tool_use", "complex_input", "empty_query"} {
		reason = r
		if d := pick(); d.Alias != "prism-smart" || d.Reason != r {
			t.Fatalf("규칙으로 고성능에 보내는 요청은 그대로여야 함: %+v", d)
		}
	}
	reason, learned = "embedding_router", ""
	if d := pick(); d.Alias != "prism-smart" || d.Reason != "embedding_router" {
		t.Fatalf("판단이 없으면 기존 선택을 따라야 함: %+v", d)
	}
	learned = "prism-fast"
	t.Setenv("ROUTER_RECORD_ONLY", "true")
	if d := pick(); d.Alias != "prism-smart" || d.Reason != "record_only_fast" {
		t.Fatalf("기록만 설정이 우선해야 함: %+v", d)
	}
}
