package main

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
)

func newTestStore(t *testing.T) (*shared, *miniredis.Miniredis) {
	t.Helper()
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr(), MaxRetries: -1, DialerRetries: 1})
	t.Cleanup(func() { client.Close() })
	return &shared{rdb: client}, server
}

func newTestLimits(t *testing.T) (*sharedLimits, *miniredis.Miniredis) {
	t.Helper()
	store, server := newTestStore(t)
	return newSharedLimits(store), server
}

func testCaller(budget money) caller {
	return caller{KeyID: 1, OwnerID: 2, Limits: limits{
		Budget: budget, OnLimit: onLimitBlock, TeamRPM: 1000, TeamTPM: 1_000_000, KeyRPM: 1000, KeyTPM: 1_000_000,
	}}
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
			l, server := newTestLimits(t)
			c := testCaller(1000 * dollar)
			tt.change(&c.Limits)
			server.SetTime(now)
			for i := range tt.pass {
				if _, err := l.take(t.Context(), c, tt.tokens); err != nil {
					t.Fatalf("%d번째 요청이 거부됐다: %v", i+1, err)
				}
			}
			server.SetTime(now.Add(20 * time.Second))
			_, err := l.take(t.Context(), c, tt.tokens)
			var fast errTooFast
			if !errors.As(err, &fast) || fast.Who != tt.who || fast.Wait != 40 {
				t.Fatalf("오류 = %#v", err)
			}
			server.SetTime(now.Add(60 * time.Second))
			if _, err := l.take(t.Context(), c, tt.tokens); err != nil {
				t.Errorf("안내한 시간 뒤에도 거부됐다: %v", err)
			}
		})
	}

	l, _ := newTestLimits(t)
	c := testCaller(1000 * dollar)
	c.Limits.KeyTPM = 100
	if _, err := l.take(t.Context(), c, 101); !errors.Is(err, errTooManyEver) {
		t.Errorf("기다려도 통과할 수 없는 요청 = %v", err)
	}
	h, _ := l.take(t.Context(), c, 90)
	l.finish(t.Context(), h, 10)
	if _, err := l.take(t.Context(), c, 90); err != nil {
		t.Errorf("쓰지 않은 토큰이 돌아오지 않았다: %v", err)
	}
}

func TestTemporaryLimits(t *testing.T) {
	l, server := newTestLimits(t)
	c := testCaller(10 * dollar)
	server.SetError("고장")
	for i := range tempPerMinute {
		h, err := l.take(t.Context(), c, 1)
		if err != nil {
			t.Fatalf("임시 한도 안의 %d번째 요청이 거부됐다: %v", i+1, err)
		}
		l.finish(t.Context(), h, 5)
	}
	var fast errTooFast
	if _, err := l.take(t.Context(), c, 1); !errors.As(err, &fast) || fast.Who != "임시" || fast.Wait < 1 {
		t.Errorf("임시 한도를 넘은 요청 = %v", err)
	}
	other := c
	other.OwnerID = 3
	if _, err := l.take(t.Context(), other, 1); err != nil {
		t.Errorf("다른 팀이 거부됐다: %v", err)
	}
	l.recover(t.Context())
	if down, _ := l.store.down(); !down {
		t.Error("고장 났는데 복구된 것으로 봤다")
	}
	server.SetError("")
	l.recover(t.Context())
	if down, _ := l.store.down(); down {
		t.Error("복구를 알아채지 못했다")
	}
	if _, err := l.take(t.Context(), c, 1); err != nil {
		t.Errorf("복구된 뒤에도 거부됐다: %v", err)
	}
	l.store.downSince = time.Now().Add(-tempFor)
	if _, err := l.take(t.Context(), c, 1); !errors.Is(err, errLimitsDown) {
		t.Errorf("5분이 지난 뒤 = %v", err)
	}
}

func TestMaxCost(t *testing.T) {
	req, err := parseChat([]byte(question))
	if err != nil {
		t.Fatal(err)
	}
	p := testModels["prism-fake"].Price
	if got := p.maxCost(1000, req); got.String() != "0.01800000" { // 입력 2000×1 + 출력 8000×2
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

func TestToolsKeepLongerDefault(t *testing.T) {
	r := httptest.NewRequest(http.MethodPost, "/v1/responses", nil)
	for body, want := range map[string]int{
		`{"model":"a","input":"안녕"}`:                        toolMaxTokens,
		`{"model":"a","input":"안녕","max_output_tokens":50}`: 50,
	} {
		req, err := parseNativeRequest(r, []byte(body), openAIResponsesSpec())
		if err != nil || req.MaxTokens != want {
			t.Errorf("%s: 상한 = %d, %v", body, req.MaxTokens, err)
		}
	}
}

func TestOutputCapSentToBothProviders(t *testing.T) {
	for _, tt := range []struct{ extra, want string }{
		{``, `8000`}, {`"max_tokens":50,`, `50`}, {`"max_completion_tokens":70,`, `70`}, {`"max_completion_tokens":null,`, `8000`},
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
