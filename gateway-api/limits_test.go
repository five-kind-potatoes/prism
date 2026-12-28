package main

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

// testLimits는 메모리에서 도는 Redis와 가짜 DB 기록으로 한도를 센다.
type testLimits struct {
	*sharedLimits
	redis  *miniredis.Miniredis
	logged atomic.Int64 // DB에 기록된 사용액
	alerts atomic.Int64
	dbDown atomic.Bool
}

func newTestStore(t *testing.T) (*shared, *miniredis.Miniredis) {
	t.Helper()
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr(), MaxRetries: -1, DialerRetries: 1})
	t.Cleanup(func() { client.Close() })
	return &shared{rdb: client}, server
}

func newTestLimits(t *testing.T) *testLimits {
	t.Helper()
	store, server := newTestStore(t)
	l := &testLimits{sharedLimits: newSharedLimits(store, nil), redis: server}
	l.spent = func(context.Context, int64, time.Time) (money, error) {
		if l.dbDown.Load() {
			return 0, errors.New("DB 장애")
		}
		return money(l.logged.Load()), nil
	}
	l.alert = func(context.Context, caller, time.Time, money) error { l.alerts.Add(1); return nil }
	return l
}

// finish는 실제와 같은 순서로 기록한 뒤 정산한다.
func (l *testLimits) finish(ctx context.Context, h *hold, charged money, tokens int64) {
	l.logged.Add(int64(charged))
	l.settle(ctx, h, charged, tokens)
}

func testCaller(budget money) caller {
	return caller{KeyID: 1, TeamID: 2, Limits: limits{
		Budget: budget, OnLimit: onLimitBlock, TeamRPM: 1000, TeamTPM: 1_000_000, KeyRPM: 1000, KeyTPM: 1_000_000,
	}}
}

func TestBudgetHoldsUnderConcurrency(t *testing.T) {
	l, c := newTestLimits(t), testCaller(10*dollar)
	var passed atomic.Int64
	var all sync.WaitGroup
	holds := make(chan *hold, 100)
	for range 100 {
		all.Go(func() {
			h, err := l.reserve(t.Context(), c, 3*dollar, 1, false)
			if err == nil {
				passed.Add(1)
				holds <- h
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
		l.finish(t.Context(), <-holds, dollar, 1)
	}
	for i, want := range []error{nil, nil, errOverBudget} { // 7달러가 남았다
		if _, err := l.reserve(t.Context(), c, 3*dollar, 1, false); !errors.Is(err, want) {
			t.Errorf("%d번째 = %v, 기대값 %v", i+1, err, want)
		}
	}
	if _, err := l.reserve(t.Context(), c, 3*dollar, 1, true); err != nil {
		t.Errorf("차단하지 않는 팀이 거부됐다: %v", err)
	}
}

func TestExtendTakesMoreBudget(t *testing.T) {
	l, c := newTestLimits(t), testCaller(5*dollar)
	h, _ := l.reserve(t.Context(), c, 2*dollar, 1, false)
	if err := l.extend(t.Context(), h, 2*dollar, false); err != nil || h.Amount != 4*dollar {
		t.Fatalf("금액 = %v, 오류 = %v", h.Amount, err)
	}
	if err := l.extend(t.Context(), h, 2*dollar, false); !errors.Is(err, errOverBudget) {
		t.Errorf("오류 = %v", err)
	}
	l.finish(t.Context(), h, dollar, 1)
	if _, err := l.reserve(t.Context(), c, 4*dollar, 1, false); err != nil {
		t.Errorf("빼 둔 금액이 돌아오지 않았다: %v", err)
	}
}

func TestBudgetRebuiltFromLogs(t *testing.T) {
	l, c := newTestLimits(t), testCaller(10*dollar)
	l.logged.Store(int64(8 * dollar))
	if _, err := l.reserve(t.Context(), c, 3*dollar, 1, false); !errors.Is(err, errOverBudget) {
		t.Errorf("DB 기록이 예산에 들어가지 않았다: %v", err)
	}
	h, _ := l.reserve(t.Context(), c, dollar, 1, false)
	l.redis.FlushAll() // 답변 도중 Redis의 내용이 사라졌다
	if _, err := l.reserve(t.Context(), c, dollar, 1, false); err != nil {
		t.Fatal(err)
	}
	l.finish(t.Context(), h, dollar, 1)
	if err := l.syncAll(t.Context()); err != nil {
		t.Fatal(err)
	}
	book := ledger{2, monthOf(time.Now())}.key()
	if spent := l.redis.HGet(book, "spent"); spent != "900000000" {
		t.Errorf("사용액 = %s", spent)
	}
}

func TestRateLimits(t *testing.T) {
	now := time.Now()
	tests := []struct {
		name   string
		change func(*limits)
		tokens int64
		pass   int
		who    string
	}{
		{"팀 요청 수", func(l *limits) { l.TeamRPM = 5 }, 1, 5, "팀"},
		{"키 요청 수", func(l *limits) { l.KeyRPM = 3 }, 1, 3, "키"},
		{"팀 토큰 수", func(l *limits) { l.TeamTPM = 100 }, 40, 2, "팀"},
		{"키 토큰 수", func(l *limits) { l.KeyTPM = 100 }, 30, 3, "키"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			l, c := newTestLimits(t), testCaller(1000*dollar)
			tt.change(&c.Limits)
			l.redis.SetTime(now)
			for i := range tt.pass {
				if _, err := l.reserve(t.Context(), c, 1, tt.tokens, false); err != nil {
					t.Fatalf("%d번째 요청이 거부됐다: %v", i+1, err)
				}
			}
			l.redis.SetTime(now.Add(20 * time.Second))
			_, err := l.reserve(t.Context(), c, 1, tt.tokens, true) // 예산 방식과 관계없이 거부한다
			var fast errTooFast
			if !errors.As(err, &fast) || fast.Who != tt.who || fast.Wait != 40 {
				t.Fatalf("오류 = %#v", err)
			}
			l.redis.SetTime(now.Add(60 * time.Second))
			if _, err := l.reserve(t.Context(), c, 1, tt.tokens, false); err != nil {
				t.Errorf("안내한 시간 뒤에도 거부됐다: %v", err)
			}
		})
	}

	l, c := newTestLimits(t), testCaller(1000*dollar)
	c.Limits.KeyTPM = 100
	if _, err := l.reserve(t.Context(), c, 1, 101, false); !errors.Is(err, errTooManyEver) {
		t.Errorf("기다려도 통과할 수 없는 요청 = %v", err)
	}
	h, _ := l.reserve(t.Context(), c, 1, 90, false)
	l.finish(t.Context(), h, 1, 10)
	if _, err := l.reserve(t.Context(), c, 1, 90, false); err != nil {
		t.Errorf("쓰지 않은 토큰이 돌아오지 않았다: %v", err)
	}
}

func TestTemporaryLimits(t *testing.T) {
	l, c := newTestLimits(t), testCaller(10*dollar)
	before, _ := l.reserve(t.Context(), c, 2*dollar, 1, false)
	l.redis.SetError("고장")

	var temps []*hold
	for i := range tempPerMinute {
		h, err := l.reserve(t.Context(), c, dollar, 1, false)
		if err != nil {
			t.Fatalf("임시 한도 안의 %d번째 요청이 거부됐다: %v", i+1, err)
		}
		temps = append(temps, h)
	}
	var fast errTooFast
	if _, err := l.reserve(t.Context(), c, dollar, 1, false); !errors.As(err, &fast) || fast.Who != "임시" || fast.Wait < 1 {
		t.Errorf("임시 한도를 넘은 요청 = %v", err)
	}
	other := c
	other.TeamID = 3
	if _, err := l.reserve(t.Context(), other, dollar, 1, false); err != nil {
		t.Errorf("다른 팀이 거부됐다: %v", err)
	}
	if _, err := l.reserve(t.Context(), other, 11*dollar, 1, false); !errors.Is(err, errOverBudget) {
		t.Errorf("예산을 넘은 요청 = %v", err)
	}

	l.finish(t.Context(), before, dollar, 1)
	for _, h := range temps[:4] {
		l.finish(t.Context(), h, dollar, 1)
	}
	l.recover(t.Context())
	if down, _ := l.store.down(); !down {
		t.Error("고장 났는데 복구된 것으로 봤다")
	}
	l.redis.SetError("")
	l.recover(t.Context())
	if down, _ := l.store.down(); down {
		t.Error("복구를 알아채지 못했다")
	}
	book := ledger{2, monthOf(time.Now())}.key()
	if spent, held := l.redis.HGet(book, "spent"), l.redis.HGet(book, "held"); spent != "500000000" || held != "0" {
		t.Errorf("복구 뒤 사용액 = %s, 빼 둔 금액 = %s", spent, held)
	}

	l.store.downSince = time.Now().Add(-tempFor)
	if _, err := l.reserve(t.Context(), c, 1, 1, false); !errors.Is(err, errLimitsDown) {
		t.Errorf("5분이 지난 뒤 = %v", err)
	}
	l.store.downSince = time.Now()
	l.dbDown.Store(true)
	other.TeamID = 4
	if _, err := l.reserve(t.Context(), other, 1, 1, false); !errors.Is(err, errLimitsDown) {
		t.Errorf("DB까지 고장 났을 때 = %v", err)
	}
}

func TestAlertOnce(t *testing.T) {
	l, c := newTestLimits(t), testCaller(10*dollar)
	for i, want := range []int64{0, 1, 1} { // 4달러, 8달러(80%), 9달러
		h, err := l.reserve(t.Context(), c, dollar, 1, false)
		if err != nil {
			t.Fatal(err)
		}
		l.finish(t.Context(), h, []money{4, 4, 1}[i]*dollar, 1)
		if got := l.alerts.Load(); got != want {
			t.Errorf("%d번째 뒤 알림 = %d, 기대값 %d", i+1, got, want)
		}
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

func TestMaxCost(t *testing.T) {
	req, err := parseChat([]byte(question))
	if err != nil {
		t.Fatal(err)
	}
	p := testModels["prism-fake"].Price
	if got := p.maxCost(1000, req); got.String() != "0.03400000" { // 입력 2000×1 + 출력 16000×2
		t.Errorf("기본 상한 = %s", got)
	}
	req.MaxTokens, req.Answers = 100, 3
	if got := p.maxCost(1000, req); got.String() != "0.00260000" { // 2000×1 + 300×2
		t.Errorf("상한과 답변 개수 = %s", got)
	}
	long := testModels["prism-fast"].Price
	var u usage
	u.PromptTokens, u.CompletionTokens = 300_000, 300
	if got, real := long.maxCost(300_000, req), long.cost(u); got < real {
		t.Errorf("최대 비용 %s이 실제 비용 %s보다 작다", got, real)
	}
}

func TestOutputCapSentToBothProviders(t *testing.T) {
	for _, tt := range []struct{ extra, want string }{
		{``, `16000`}, {`"max_tokens":50,`, `50`}, {`"max_completion_tokens":70,`, `70`}, {`"max_completion_tokens":null,`, `16000`},
	} {
		req, err := parseChat([]byte(`{` + tt.extra + `"model":"a","messages":[{"role":"user","content":"안녕"}]}`))
		if err != nil {
			t.Fatal(err)
		}
		openai, _ := req.bodyFor(model{Name: "m"})
		claude, _, _ := req.claudeBody(model{Name: "m"})
		for name, body := range map[string][]byte{"OpenAI": openai, "Claude": claude} {
			if !strings.Contains(string(body), `tokens":`+tt.want) {
				t.Errorf("%s %s = %s", name, tt.extra, body)
			}
		}
	}
	for _, wrong := range []string{`"max_tokens":0`, `"max_tokens":"a"`, `"max_completion_tokens":1.5`, `"n":0`, `"n":999`} {
		if _, err := parseChat([]byte(`{` + wrong + `,"model":"a","messages":[{"role":"user","content":"안녕"}]}`)); err == nil {
			t.Errorf("%s를 받았다", wrong)
		}
	}
}

func TestUnpredictable(t *testing.T) {
	for extra, want := range map[string]bool{
		`"content":"글"`:  false,
		`"content":null`: false,
		`"content":[{"type":"text","text":"글"}]`:                    false,
		`"content":[{"type":"image_url","image_url":{}}]`:           true,
		`"content":[{"type":"file","file":{}}]`:                     true,
		`"content":"글"}],"web_search_options":{},"x":[{"a":1`:       true,
		`"content":"글"}],"service_tier":"priority","x":[{"a":1`:     true,
		`"content":"글"}],"service_tier":"default","x":[{"a":1`:      false,
		`"content":"글"}],"tools":[{"type":"function"}],"x":[{"a":1`: false,
		`"content":"글"}],"tools":[{"type":"mcp"}],"x":[{"a":1`:      true,
		`"content":"글"}],"modalities":["text","audio"],"x":[{"a":1`: true,
	} {
		req, err := parseChat([]byte(`{"model":"a","messages":[{"role":"user",` + extra + `}]}`))
		if err != nil {
			t.Fatal(extra, err)
		}
		if got := req.unpredictable(); (got != "") != want {
			t.Errorf("%s → %q", extra, got)
		}
	}
}
