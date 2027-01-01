package main

import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

// 답변이 도중에 끊기면 받은 글로 비용을 어림하고, 어림할 수 없으면 최대 비용을 뺀다.
func TestInterruptedAnswerCost(t *testing.T) {
	const fakeText = `{"choices":[{"delta":{"content":"안녕하세요"}}]}` // 15바이트
	const start = `{"type":"message_start","message":{"id":"m","model":"claude-x","usage":{"input_tokens":100,"output_tokens":1}}}`
	const text = `{"type":"content_block_delta","delta":{"type":"text_delta","text":"안녕하세요"}}`
	block := func(kind string) string {
		return `{"type":"content_block_start","content_block":{"type":"` + kind + `"}}`
	}

	claude := price{Input: 4, CachedInput: 0.2, CacheWrite: 5, Output: 20} // 최대 비용은 $0.165쯤
	var exact usage
	exact.PromptTokens, exact.CompletionTokens = 100, 15
	tests := []struct {
		name, alias string
		events      []string
		want        func(spent money) bool
	}{
		{"받은 글만큼", "prism-fake", []string{fakeText}, func(m money) bool { return m > 0 && m < 200_000 }},
		{"Claude는 알려준 입력 토큰으로", "claude", []string{start, block("text"), text}, func(m money) bool { return m == claude.cost(exact) }},
		{"추론했으면 걸린 시간으로", "claude", []string{start, block("thinking"), block("text"), text}, func(m money) bool { return m >= claude.cost(exact) && m < 2_000_000 }},
		{"추론하다 끊겨도 걸린 시간으로", "claude", []string{start, block("thinking")}, func(m money) bool { return m > 0 && m < 2_000_000 }},
		{"답변을 시작하지 않았으면 최대 비용", "claude", []string{`{"type":"ping"}`}, func(m money) bool { return m >= 16_000_000 }},
		{"입력 토큰을 모르면 최대 비용", "claude", []string{`{"type":"message_start","message":{"id":"m"}}`, block("thinking"), block("text"), text}, func(m money) bool { return m >= 16_000_000 }},
	}
	for _, tt := range tests {
		for _, who := range []string{"공급사", "서비스"} { // 끊은 쪽
			t.Run(tt.name+"/"+who, func(t *testing.T) {
				sent := make(chan struct{})
				g, logs := directGateway(t, func(w http.ResponseWriter, r *http.Request) {
					for _, event := range tt.events {
						sendChunk(w, event)
					}
					if who == "서비스" {
						close(sent)
						<-r.Context().Done()
					}
				})
				g.findModel = func(ctx context.Context, alias string) (model, error) {
					m, err := findTestModel(ctx, alias)
					if alias == "claude" {
						m.Price = claude
					}
					return m, err
				}
				g.answerLimit, g.firstTokenLimit, g.retryWaits = 3*time.Second, 3*time.Second, nil
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				if who == "서비스" {
					go func() { <-sent; time.Sleep(100 * time.Millisecond); cancel() }()
				}
				streamDirectly(ctx, g, testCaller(100*dollar), strings.Replace(question, `"prism-fake"`, `"`+tt.alias+`","stream":true`, 1))
				e := nextLog(t, logs)
				if e.Budget == nil || !tt.want(*e.Budget) || e.Usage != nil {
					t.Errorf("예산에서 뺀 금액 = %v, 사용량 = %v, 오류 = %s", e.Budget, e.Usage, e.ErrorCode)
				}
			})
		}
	}
}

func TestGuessesOnlyWhenReasoningIsVisible(t *testing.T) {
	openai := provider{Adapter: defaultOpenAIAdapter}
	for _, tt := range []struct {
		provider, model, extra string
		want                   bool
	}{
		{"openai", "gpt-6-luna", ``, false},
		{"openai", "gpt-6-luna", `"reasoning_effort":"low",`, false},
		{"openai", "gpt-6-luna", `"reasoning_effort":"none",`, true},
		{"openai", "gpt-6-luna", `"tools":[{"type":"function"}],`, true},
		{"openai", "gpt-6.2-sol", `"tools":[{"type":"function"}],`, false},
		{"gemini", "gemini-x", ``, false},
		{"local", "local-x", ``, false},
	} {
		req, err := parseChat([]byte(`{` + tt.extra + `"model":"a","messages":[{"role":"user","content":"안녕"}]}`))
		if err != nil {
			t.Fatal(err)
		}
		if got := newPartialAnswer(openai, model{Provider: tt.provider, Name: tt.model}, req).canSee; got != tt.want {
			t.Errorf("%s %s = %v", tt.model, tt.extra, got)
		}
	}
}

func TestHiddenReasoningCostsByTime(t *testing.T) {
	p := price{Input: 4, CachedInput: 0.2, CacheWrite: 5, Output: 20}
	const most = 16_500_000
	a := partialAnswer{speed: fastestTokens(model{Name: "claude-opus-5-6"}), canSee: true, hidden: true, bytes: 900, input: &claudeUsage{InputTokens: 100}}
	for took, want := range map[time.Duration]money{
		time.Second:     1_840_000, // 시간(250개)보다 받은 글(900바이트)이 많다. 100×4 + 900×20
		5 * time.Second: 2_540_000, // 100×4 + 1250×20
		time.Minute:     most,
	} {
		if got := a.cost(p, 100, most, took); got != want {
			t.Errorf("%s: 어림한 금액 = %s, 원하는 값 = %s", took, got, want)
		}
	}
}

func TestUnmeasuredModelsCountAsFast(t *testing.T) {
	for name, want := range map[string]float64{"claude-opus-5-6": 250, "claude-haiku-5-5": 600, "claude-sonnet-5-6": 600} {
		if got := fastestTokens(model{Name: name}); got != want {
			t.Errorf("%s = %v", name, got)
		}
	}
}

func TestGuessNeverExceedsMost(t *testing.T) {
	a := partialAnswer{canSee: true, bytes: 1_000_000}
	if got := a.cost(testModels["prism-fake"].Price, 100, 500, time.Second); got != 500 {
		t.Errorf("어림한 금액 = %s", got)
	}
}
