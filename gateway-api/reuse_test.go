package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
)

// reuseGateway는 부를 때마다 "답변1", "답변2"처럼 다르게 답하는 LLM에 연결한다.
func reuseGateway(t *testing.T, change ...func(*gateway)) (*gateway, *atomic.Int64, *miniredis.Miniredis, chan requestLog) {
	t.Helper()
	store, server := newTestStore(t)
	calls := &atomic.Int64{}
	var g *gateway
	_, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "잘림") {
			fmt.Fprint(w, `{"choices":[{"message":{"content":"잘린 답"},"finish_reason":"length"}],"usage":{"prompt_tokens":1000,"completion_tokens":100}}`)
			return
		}
		if strings.Contains(string(body), `"stream":true`) {
			sendChunk(w, fmt.Sprintf(`{"choices":[{"delta":{"role":"assistant","content":"답변"}}]}`))
			sendChunk(w, fmt.Sprintf(`{"choices":[{"delta":{"content":"%d"},"finish_reason":"stop"}]}`, n))
			sendChunk(w, `{"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":100}}`)
			sendChunk(w, `[DONE]`)
			return
		}
		fmt.Fprintf(w, `{"choices":[{"message":{"role":"assistant","content":"답변%d"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":100}}`, n)
	}, 5*time.Second, append([]func(*gateway){func(made *gateway) {
		g = made
		g.store = store
		g.box, _ = newBox(testSecret)
		g.findModel = func(ctx context.Context, alias string) (model, error) {
			m, err := findTestModel(ctx, alias)
			m.Price = price{Input: 1, Output: 10}
			return m, err
		}
	}}, change...)...)
	return g, calls, server, logs
}

func reusing(mode string) caller {
	return caller{KeyID: 1, TeamID: 2, ServiceID: 3, Limits: limits{Budget: dollar, OnLimit: onLimitBlock}, Saving: saving{Reuse: mode, ReuseMinutes: 60, ReuseVersion: 1}}
}

func asks(text string, more ...string) string {
	return fmt.Sprintf(`{"model":"prism-fake","messages":[{"role":"system","content":"규정"},{"role":"user","content":%q}]%s}`, text, strings.Join(more, ""))
}

func TestReuseSameAnswer(t *testing.T) {
	g, calls, server, logs := reuseGateway(t)
	c := reusing(reuseSame)
	first := chatDirectly(g, c, asks("연차 며칠이야?"))
	if e := <-logs; e.Reused != "" || e.Saved != nil || !strings.Contains(first.Body.String(), "답변1") {
		t.Fatalf("첫 답변 = %s, 기록 = %+v", first.Body, e)
	}
	for _, key := range server.Keys() {
		if value, _ := server.Get(key); strings.Contains(key+value, "연차") || strings.Contains(value, "답변") {
			t.Errorf("원문이 그대로 저장됐다: %s", key)
		}
		if ttl := server.TTL(key); ttl != time.Hour {
			t.Errorf("저장하는 시간 = %v", ttl)
		}
	}

	again := chatDirectly(g, c, asks("연차 며칠이야?", `,"user":"다른 직원"`))
	e := <-logs
	if !strings.Contains(again.Body.String(), "답변1") || again.Header().Get("X-Prism-Reused") != "same" || calls.Load() != 1 {
		t.Errorf("다시 쓴 답변 = %s, 호출 = %d", again.Body, calls.Load())
	}
	// 입력 1000토큰 × $1 + 출력 100토큰 × $10 = $0.002
	if e.Reused != "same" || e.Saved == nil || *e.Saved != dollar/500 || e.Usage == nil || e.Model.Price.cost(*e.Usage) != 0 || e.Attempts != 0 || e.Budget != nil || e.Status != 200 {
		t.Errorf("기록 = %+v", e)
	}

	// 스트리밍으로 물어도 같은 답변을 조각으로 보낸다
	stream := chatDirectly(g, c, asks("연차 며칠이야?", `,"stream":true,"stream_options":{"include_usage":true}`))
	if body := stream.Body.String(); !strings.Contains(body, `"content":"답변1"`) || !strings.Contains(body, `"prompt_tokens":0`) || !strings.HasSuffix(body, "data: [DONE]\n\n") || calls.Load() != 1 {
		t.Errorf("스트리밍 = %s", body)
	}
	if e := <-logs; e.FirstTokenMS == nil || e.Reused != "same" {
		t.Errorf("스트리밍 기록 = %+v", e)
	}

	server.FastForward(time.Hour)
	if w := chatDirectly(g, c, asks("연차 며칠이야?")); !strings.Contains(w.Body.String(), "답변2") {
		t.Errorf("시간이 지났는데 옛 답변을 보냈다: %s", w.Body)
	}
}

func TestReuseFromStream(t *testing.T) {
	g, calls, _, logs := reuseGateway(t)
	chatDirectly(g, reusing(reuseSame), asks("질문이야", `,"stream":true`))
	<-logs
	if w := chatDirectly(g, reusing(reuseSame), asks("질문이야")); !strings.Contains(w.Body.String(), "답변1") || calls.Load() != 1 {
		t.Errorf("답변 = %s, 호출 = %d", w.Body, calls.Load())
	}
}

// 하나라도 다르면 저장한 답변을 쓰지 않는다.
func TestReuseNeverCrosses(t *testing.T) {
	with := func(change func(*caller)) caller { c := reusing(reuseSimilar); change(&c); return c }
	same := asks("연차 며칠이야?")
	tests := []struct {
		name string
		c    caller
		body string
	}{
		{"다른 팀", with(func(c *caller) { c.TeamID = 9 }), same},
		{"다른 서비스", with(func(c *caller) { c.ServiceID = 9 }), same},
		{"저장한 답변을 비움", with(func(c *caller) { c.Saving.ReuseVersion = 2 }), same},
		{"꺼 둔 서비스", with(func(c *caller) { c.Saving.Reuse = "off" }), same},
		{"다른 질문", reusing(reuseSimilar), asks("반차 며칠이야?")},
		{"다른 모델", reusing(reuseSimilar), strings.Replace(same, "prism-fake", "claude", 1)},
		{"지시문이 바뀜", reusing(reuseSimilar), strings.Replace(same, "규정", "규정 v2", 1)},
		{"참고 문서가 바뀜", reusing(reuseSimilar), asks("연차 며칠이야?", `,"prism":{"references":[{"id":"휴가","version":"2"}]}`)},
		{"프롬프트 버전이 바뀜", reusing(reuseSimilar), asks("연차 며칠이야?", `,"prism":{"prompt_version":"v2"}`)},
		{"답변 길이가 다름", reusing(reuseSimilar), asks("연차 며칠이야?", `,"max_tokens":10`)},
		{"새로 만들라고 함", reusing(reuseSimilar), asks("연차 며칠이야?", `,"prism":{"fresh":true}`)},
		{"앞선 대화가 있음", reusing(reuseSimilar), `{"model":"prism-fake","messages":[{"role":"system","content":"규정"},{"role":"user","content":"반차"},{"role":"assistant","content":"네"},{"role":"user","content":"연차 며칠이야?"}]}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			g, _, _, logs := reuseGateway(t, func(g *gateway) {
				g.providers["fake-claude"] = g.providers["fake"]
			})
			chatDirectly(g, reusing(reuseSimilar), same)
			<-logs
			w := chatDirectly(g, tt.c, tt.body)
			if e := <-logs; e.Reused != "" || strings.Contains(w.Body.String(), "답변1") {
				t.Errorf("저장한 답변이 나갔다: %s", w.Body)
			}
		})
	}
}

func TestReuseNotKept(t *testing.T) {
	tests := map[string]string{
		"개인정보를 가린 질문": asks("010-1234-5678로 전화해도 돼?"),
		"도구를 쓰는 질문":   asks("질문", `,"tools":[{"type":"function","function":{"name":"f"}}]`),
		"잘린 답변":       asks("잘림"),
		"도구 결과가 있음":   `{"model":"prism-fake","messages":[{"role":"user","content":"a"},{"role":"assistant","content":null,"tool_calls":[{"id":"1","type":"function","function":{"name":"f","arguments":"{}"}}]},{"role":"tool","tool_call_id":"1","content":"내 연차 3일"}]}`,
		"여러 개를 만듦":    asks("질문", `,"n":2`),
	}
	for name, body := range tests {
		t.Run(name, func(t *testing.T) {
			g, calls, server, logs := reuseGateway(t)
			for range 2 {
				chatDirectly(g, reusing(reuseSimilar), body)
				<-logs
			}
			if calls.Load() != 2 || len(server.Keys()) != 0 {
				t.Errorf("호출 = %d, 저장 = %v", calls.Load(), server.Keys())
			}
		})
	}
}

func TestReuseSimilar(t *testing.T) {
	g, calls, _, logs := reuseGateway(t)
	c := reusing(reuseSimilar)
	chatDirectly(g, c, asks("연차 신청 방법 알려줘"))
	<-logs
	w := chatDirectly(g, c, asks("연차는 어떻게 신청해?"))
	if e := <-logs; e.Reused != "similar" || !strings.Contains(w.Body.String(), "답변1") || calls.Load() != 1 {
		t.Errorf("답변 = %s, 기록 = %+v", w.Body, e)
	}
	chatDirectly(g, c, asks("연차는 어떻게 취소해?"))
	if e := <-logs; e.Reused != "" {
		t.Error("취소를 물었는데 신청의 답변을 보냈다")
	}
	chatDirectly(g, reusing(reuseSame), asks("연차 어떻게 신청해요?"))
	if e := <-logs; e.Reused != "" {
		t.Error("같은 질문만 다시 쓰는 서비스인데 말투가 다른 답변을 보냈다")
	}
}

// Redis가 고장 나거나 암호 키가 바뀌면 건너뛰고 LLM을 부른다. 예산을 다 쓴 팀에는 저장한 답변을 보낸다.
func TestReuseWhenBroken(t *testing.T) {
	g, calls, server, logs := reuseGateway(t)
	c := reusing(reuseSame)
	chatDirectly(g, c, asks("질문"))
	<-logs

	c.Limits.Budget = 0
	if w := chatDirectly(g, c, asks("질문")); w.Code != 200 {
		t.Errorf("예산을 다 쓴 팀 = %d %s", w.Code, w.Body)
	}
	<-logs
	if w := chatDirectly(g, c, asks("새 질문")); w.Code != http.StatusPaymentRequired {
		t.Errorf("예산을 다 쓴 팀의 새 질문 = %d", w.Code)
	}
	<-logs

	c = reusing(reuseSame)
	old := g.box
	g.box, _ = newBox(strings.Replace(testSecret, "AAEC", "AAED", 1))
	if w := chatDirectly(g, c, asks("질문")); w.Code != 200 || calls.Load() != 2 {
		t.Errorf("암호를 풀 수 없을 때 = %d, 호출 = %d", w.Code, calls.Load())
	}
	<-logs
	g.box = old
	server.Close()
	if w := chatDirectly(g, c, asks("질문")); w.Code != 200 || calls.Load() != 3 {
		t.Errorf("Redis 고장 = %d, 호출 = %d", w.Code, calls.Load())
	}
	<-logs
}

// 대체 모델이 한 답변은 저장하지 않는다. 원래 모델이 되살아나면 그 모델이 답해야 한다.
func TestReuseSkipsFallback(t *testing.T) {
	store, server := newTestStore(t)
	var g *gateway
	_, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		if (&calls{}).add(r) == "fake-model" {
			w.WriteHeader(500)
			return
		}
		claudeAnswers(w, false)
	}, 5*time.Second, useFallback, func(made *gateway) { g = made; g.store = store; g.box, _ = newBox(testSecret) })
	if w := chatDirectly(g, reusing(reuseSame), asks("질문")); !strings.Contains(w.Body.String(), "대신 답함") {
		t.Fatalf("답변 = %s", w.Body)
	}
	<-logs
	for _, key := range server.Keys() {
		if strings.HasPrefix(key, "answer:") {
			t.Error("대체 모델의 답변을 저장했다")
		}
	}
}

func TestTrimmedTurnsAreLogged(t *testing.T) {
	g, _, _, logs := reuseGateway(t)
	c := reusing("off")
	c.Saving.KeepTurns = 5
	w := chatDirectly(g, c, `{"model":"prism-fake","messages":`+string(talk(12))+`}`)
	if e := <-logs; e.TrimmedTurns != 5 || w.Header().Get("X-Prism-Trimmed-Turns") != "5" {
		t.Errorf("뺀 질문 = %d, 헤더 = %v", e.TrimmedTurns, w.Header())
	}
}
