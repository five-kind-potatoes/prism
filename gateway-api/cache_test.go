package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSameQuestion(t *testing.T) {
	tests := []struct {
		a, b string
		want bool
	}{
		{"연차 신청은 어떻게 하나요?", "연차 신청 방법 알려줘", true},
		{"경조사비 지급 기준 알려줘", "경조사비는 어떤 기준으로 지급되나요?", true},
		{"VPN 접속 방법 알려줘", "vpn은 어떻게 접속하나요?", true},
		{"구매는 누가 승인하나요?", "구매 승인은 누구?", false}, // 어순이 다르면 안전하게 다른 질문으로 본다
		{"연차 신청 방법 알려줘", "연차 취소 방법 알려줘", false},
		{"입사 1년 미만 연차는 몇 개인가요?", "입사 3년 미만 연차는 몇 개인가요?", false},
		{"연차 이월이 되나요?", "연차 이월이 안 되나요?", false},
		{"VPN 접속 방법 알려줘", "OTP 접속 방법 알려줘", false},
		{"엑셀 파일을 PDF로 바꾸는 방법", "PDF 파일을 엑셀로 바꾸는 방법", false},
		{"팀장이 팀원을 평가하는 기준", "팀원이 팀장을 평가하는 기준", false},
		{"회사가 직원에게 통보해야 하나요?", "직원이 회사에게 통보해야 하나요?", false},
		{"조부모상 휴가는 며칠인가요?", "부모상 휴가는 며칠인가요?", false},
		{"하루 연차 쓰면 급여가 깎이나요?", "이틀 연차 쓰면 급여가 깎이나요?", false},
		{"사내 교육은 언제 신청하나요?", "사내 교육은 어디서 신청하나요?", false},
	}
	for _, tt := range tests {
		if got := sameQuestion(tt.a, tt.b); got != tt.want {
			t.Errorf("%q, %q = %v", tt.a, tt.b, got)
		}
		if sameQuestion(tt.a, tt.b) != sameQuestion(tt.b, tt.a) {
			t.Errorf("순서를 바꾸면 결과가 다르다: %q, %q", tt.a, tt.b)
		}
	}
}

func TestAnswersAlike(t *testing.T) {
	for question, want := range map[string]bool{
		"입사 1년 미만 연차는 몇 개 생기나요?":       true,
		"해외 출장비 기준 알려줘":                true,
		"제 남은 연차는 며칠이에요?":              false,
		"내 급여 알려줘":                     false,
		"저는 연차가 며칠이에요?":                false,
		"오늘 점심 메뉴 알려줘":                 false,
		"지금 몇 시야?":                     false,
		"이번 달 매출 알려줘":                  false,
		"What is my vacation balance?": false,
		"":                             false,
		strings.Repeat("긴 질문 ", 60):    false,
	} {
		if got := answersAlike(question); got != want {
			t.Errorf("%q = %v", question, got)
		}
	}
}

func TestCacheableScope(t *testing.T) {
	read := func(body string) (string, string, bool) {
		t.Helper()
		req, err := parseChat([]byte(body))
		if err != nil {
			t.Fatal(err)
		}
		question, scope, ok := cacheable(req)
		return question, string(scope), ok
	}
	const base = `{"model":"a","messages":[{"role":"system","content":"규정 v1"},{"role":"user","content":"연차 기준은?"}]`
	question, scope, ok := read(base + `}`)
	if !ok || question != "연차 기준은?" {
		t.Fatalf("질문 = %q, %v", question, ok)
	}
	// 답을 바꾸지 않는 항목만 다르면 같은 자리다
	for _, more := range []string{`,"stream":true,"stream_options":{"include_usage":true}}`, `,"prism":{"user":"emp-1","restart":true}}`} {
		if _, other, ok := read(base + more); !ok || other != scope {
			t.Errorf("%s: scope가 달라졌다", more)
		}
	}
	for _, body := range []string{
		strings.Replace(base, "v1", "v2", 1) + `}`,
		strings.Replace(base, `"a"`, `"b"`, 1) + `}`,
		base + `,"temperature":0}`,
		base + `,"prism":{"references":[{"id":"r","version":"2","text":"15일"}]}}`,
		base + `,"prism":{"prompt_version":"v2"}}`,
	} {
		if _, other, ok := read(body); !ok || other == scope {
			t.Errorf("scope가 달라져야 한다: %s", body)
		}
	}
	for _, body := range []string{
		base + `,"tools":[]}`,
		base + `,"n":2}`,
		`{"model":"a","messages":[{"role":"user","content":"연차 기준은?"},{"role":"assistant","content":"15일"},{"role":"user","content":"더 알려줘"}]}`,
		`{"model":"a","messages":[{"role":"user","content":[{"type":"text","text":"이 그림은?"},{"type":"image_url","image_url":{"url":"x"}}]}]}`,
	} {
		if _, _, ok := read(body); ok {
			t.Errorf("캐시를 쓰면 안 된다: %s", body)
		}
	}
}

// memCache는 DB 대신 쓰는 캐시다. 벡터가 같으면 유사도가 1이다.
type memCache struct {
	sync.Mutex
	slots   []*cacheSlot
	answers []cachedAnswer
	saved   chan string
	err     error
}

func (m *memCache) nearest(_ context.Context, s *cacheSlot, _ []string) (found []cachedAnswer, _ error) {
	m.Lock()
	defer m.Unlock()
	for i, slot := range m.slots {
		if slot.ServiceID == s.ServiceID && slot.TeamID == s.TeamID && slot.Scope == s.Scope {
			a := m.answers[i]
			a.Similarity = float64(slot.Vector[0] * s.Vector[0])
			found = append(found, a)
		}
	}
	return found, m.err
}

func (m *memCache) save(_ context.Context, s *cacheSlot, mo model, alias string, cost money) error {
	m.Lock()
	defer m.Unlock()
	m.slots = append(m.slots, s)
	m.answers = append(m.answers, cachedAnswer{Question: s.Question, Answer: s.answer.String(), Alias: alias, Model: model{Provider: mo.Provider, Name: mo.Name}, Cost: cost})
	m.saved <- s.Question
	return nil
}

func (m *memCache) deleteOld(context.Context) (int64, error) { return 0, nil }

// startCached는 캐시를 켠 서비스의 Gateway다. LLM을 부른 횟수를 calls로 센다.
func startCached(t *testing.T, change ...func(*gateway)) (ask1 func(body string, headers ...string) (*http.Response, string), logs chan requestLog, store *memCache, calls *int) {
	t.Helper()
	calls, store = new(int), &memCache{saved: make(chan string, 10)}
	llm := func(w http.ResponseWriter, r *http.Request) {
		*calls++
		var body struct{ Stream bool }
		json.NewDecoder(r.Body).Decode(&body)
		if !body.Stream {
			io.WriteString(w, `{"choices":[{"message":{"content":"15일입니다"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}`)
			return
		}
		io.WriteString(w, `data: {"choices":[{"delta":{"content":"15일"}}]}`+"\n\n"+
			`data: {"choices":[{"delta":{"content":"입니다"}}]}`+"\n\n"+
			`data: {"choices":[{"delta":{},"finish_reason":"stop"}]}`+"\n\n"+
			`data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}`+"\n\ndata: [DONE]\n\n")
	}
	var g *gateway
	_, logs = startGateway(t, llm, time.Second, func(made *gateway) {
		g = made
		g.cache = &answerCache{store: store, embed: func(context.Context, string) ([]float32, string, error) { return []float32{1}, "v1", nil }}
	})
	for _, c := range change {
		c(g)
	}
	return func(body string, headers ...string) (*http.Response, string) {
		t.Helper()
		r, _ := http.NewRequestWithContext(context.WithValue(t.Context(), callerKey{}, caller{KeyID: 1, TeamID: 2, ServiceID: 3, CacheOn: true}), "POST", "/", strings.NewReader(body))
		for i := 0; i+1 < len(headers); i += 2 {
			r.Header.Set(headers[i], headers[i+1])
		}
		w := httptest.NewRecorder()
		g.chat(w, r)
		resp := w.Result()
		text, _ := io.ReadAll(resp.Body)
		return resp, string(text)
	}, logs, store, calls
}

const (
	cacheAsk    = `{"model":"prism-fake","messages":[{"role":"user","content":"연차 신청은 어떻게 하나요?"}]}`
	cacheAgain  = `{"model":"prism-fake","messages":[{"role":"user","content":"연차 신청 방법 알려줘"}]}`
	cacheCancel = `{"model":"prism-fake","messages":[{"role":"user","content":"연차 취소 방법 알려줘"}]}`
)

func waitSaved(t *testing.T, store *memCache) {
	t.Helper()
	select {
	case <-store.saved:
	case <-time.After(3 * time.Second):
		t.Fatal("답변이 저장되지 않았다")
	}
}

func TestCacheReplaysSameMeaning(t *testing.T) {
	ask, logs, store, calls := startCached(t)
	if resp, _ := ask(cacheAsk); resp.Header.Get("X-Prism-Cache") != "miss" {
		t.Error("처음에는 miss여야 한다")
	}
	first := nextLog(t, logs)
	waitSaved(t, store)

	resp, body := ask(cacheAgain)
	if *calls != 1 || resp.Header.Get("X-Prism-Cache") != "hit" || !strings.Contains(body, `"content":"15일입니다"`) {
		t.Fatalf("LLM 호출 %d번, %s", *calls, body)
	}
	e := nextLog(t, logs)
	if e.Cached == nil || e.Cached.Cost != first.Model.Price.cost(*first.Usage) || e.Cached.Cost == 0 ||
		e.Attempts != 0 || e.Status != 200 || e.Model.Name != "fake-model" || e.Model.Price.cost(*e.Usage) != 0 {
		t.Errorf("기록 = %+v", e)
	}

	// 스트리밍으로 물어도 같은 답변을 조각으로 받는다
	stream := strings.Replace(cacheAgain, `{`, `{"stream":true,"stream_options":{"include_usage":true},`, 1)
	resp, body = ask(stream)
	if *calls != 1 || resp.Header.Get("Content-Type") != "text/event-stream" || !strings.Contains(body, "15일입니다") ||
		!strings.Contains(body, `"finish_reason":"stop"`) || !strings.Contains(body, `"total_tokens":0`) || !strings.HasSuffix(body, "data: [DONE]\n\n") {
		t.Errorf("스트리밍 = %s", body)
	}
	nextLog(t, logs)

	// 임베딩이 똑같이 나와도 낱말이 다르면 LLM이 답한다
	if ask(cacheCancel); *calls != 2 {
		t.Error("뜻이 다른 질문에 저장한 답변을 보냈다")
	}
	nextLog(t, logs)
	waitSaved(t, store)
	if ask(cacheAsk, "Cache-Control", "no-cache"); *calls != 3 {
		t.Error("no-cache면 새로 답해야 한다")
	}
}

func TestCacheKeepsStreamedAnswer(t *testing.T) {
	ask, logs, store, calls := startCached(t)
	ask(strings.Replace(cacheAsk, `{`, `{"stream":true,`, 1))
	nextLog(t, logs)
	waitSaved(t, store)
	if _, body := ask(cacheAsk); *calls != 1 || !strings.Contains(body, "15일입니다") {
		t.Errorf("LLM 호출 %d번, %s", *calls, body)
	}
}

func TestCacheSkips(t *testing.T) {
	down := errors.New("고장")
	tests := map[string]struct {
		body   string
		change func(*gateway)
	}{
		"개인 질문": {body: strings.Replace(cacheAsk, "연차", "제 연차", 1)},
		"개인정보":  {body: strings.Replace(cacheAsk, "연차", "010-1234-5678 연차", 1)},
		"임베딩 고장": {cacheAsk, func(g *gateway) {
			g.cache.embed = func(context.Context, string) ([]float32, string, error) { return nil, "", down }
		}},
		"DB 고장": {cacheAsk, func(g *gateway) { g.cache.store.(*memCache).err = down }},
		"캐시 없음": {cacheAsk, func(g *gateway) { g.cache = nil }},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			if tt.change == nil {
				tt.change = func(*gateway) {}
			}
			ask, logs, store, calls := startCached(t, tt.change)
			for range 2 {
				if resp, body := ask(tt.body); resp.StatusCode != 200 || resp.Header.Get("X-Prism-Cache") != "" {
					t.Errorf("응답 = %d %s", resp.StatusCode, body)
				}
				nextLog(t, logs)
			}
			if *calls != 2 || len(store.answers) != 0 {
				t.Errorf("LLM 호출 %d번, 저장 %d건", *calls, len(store.answers))
			}
		})
	}
}

func TestCacheRunsBeforeRouterAndSharesVector(t *testing.T) {
	routed := 0
	ask, logs, store, calls := startCached(t, func(g *gateway) {
		g.pickAlias = func(_ context.Context, req chatRequest) routeDecision {
			routed++
			if len(req.Vector) != 1 {
				t.Error("라우터가 임베딩을 다시 계산하게 된다")
			}
			return routeDecision{Alias: "prism-fake", Reason: "learned_router"}
		}
	})
	ask(strings.Replace(cacheAsk, "prism-fake", autoAlias, 1))
	nextLog(t, logs)
	waitSaved(t, store)
	ask(strings.Replace(cacheAgain, "prism-fake", autoAlias, 1))
	e := nextLog(t, logs)
	if routed != 1 || *calls != 1 || e.Requested != autoAlias || e.Alias != "prism-fake" || e.RouteReason != "semantic_cache" {
		t.Errorf("라우터 %d번, LLM %d번, 기록 = %+v", routed, *calls, e)
	}
}

// 진짜 PostgreSQL로 확인한다. 다른 팀이나 서비스, 모델이 바뀐 별칭의 답변은 찾지 않는다.
func TestCacheInDB(t *testing.T) {
	b, c := testDB(t)
	db := b.db
	ctx, store := t.Context(), dbCache{db}
	m := model{Provider: "fake", Name: "fake-model"}
	vector := make([]float32, 384)
	vector[0] = 1
	slot := func() *cacheSlot {
		s := &cacheSlot{ServiceID: c.ServiceID, TeamID: c.TeamID, Question: "연차 기준은?", Vector: vector}
		s.add("15일", "stop", false)
		return s
	}
	find := func(s *cacheSlot, aliases ...string) []cachedAnswer {
		t.Helper()
		found, err := store.nearest(ctx, s, aliases)
		if err != nil {
			t.Fatal(err)
		}
		return found
	}
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := db.Exec(ctx, sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	save := func() {
		t.Helper()
		if err := store.save(ctx, slot(), m, "prism-fake", 1234); err != nil {
			t.Fatal(err)
		}
	}

	save()
	if len(find(slot())) != 0 {
		t.Error("캐시를 끈 서비스의 답변을 저장했다")
	}
	exec(`UPDATE services SET cache_on = true WHERE id = $1`, c.ServiceID)
	save()
	save() // 같은 질문은 한 줄만 남는다
	found := find(slot(), "prism-fake")
	if len(found) != 1 || found[0].Answer != "15일" || found[0].Cost != 1234 || found[0].Model != m || found[0].Similarity < 0.999 {
		t.Fatalf("찾은 답변 = %+v", found)
	}
	other := slot()
	other.TeamID++
	service := slot()
	service.ServiceID++
	scope := slot()
	scope.Scope[0] = 1
	if len(find(other))+len(find(service))+len(find(scope))+len(find(slot(), "prism-fast")) != 0 {
		t.Error("다른 팀, 서비스, 지시문이나 쓸 수 없는 별칭의 답변을 찾았다")
	}

	log := requestLog{ID: newRequestID(), Caller: c, Alias: "prism-fake", Model: m, Status: 200, Usage: &usage{}, Cached: &found[0]}
	if err := insertLog(ctx, db, log); err != nil {
		t.Fatal(err)
	}
	var cost, saved string
	db.QueryRow(ctx, `SELECT cost_usd::float8::text, cache_saved_usd::text FROM request_logs WHERE id = $1`, log.ID).Scan(&cost, &saved)
	if cost != "0" || saved != "0.00001234" {
		t.Errorf("비용 = %q, 아낀 금액 = %q", cost, saved)
	}

	exec(`UPDATE answer_cache SET created_at = now() - interval '31 days' WHERE service_id = $1`, c.ServiceID)
	if len(find(slot())) != 0 {
		t.Error("보관 기간이 지난 답변을 찾았다")
	}
	if n, err := store.deleteOld(ctx); err != nil || n < 1 {
		t.Errorf("삭제 = %d, %v", n, err)
	}

	save()
	exec(`UPDATE answer_cache SET model_id = (SELECT id FROM models WHERE name = 'gpt-6-luna') WHERE service_id = $1`, c.ServiceID)
	if len(find(slot())) != 0 {
		t.Error("별칭이 다른 모델로 바뀌었는데 옛 답변을 찾았다")
	}
}
