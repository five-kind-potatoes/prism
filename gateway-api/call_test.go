package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// calls는 LLM이 받은 모델 이름을 순서대로 모은다.
type calls struct {
	sync.Mutex
	models []string
}

func (c *calls) add(r *http.Request) string {
	var body struct{ Model string }
	json.NewDecoder(r.Body).Decode(&body)
	c.Lock()
	defer c.Unlock()
	c.models = append(c.models, body.Model)
	return body.Model
}

func (c *calls) String() string {
	c.Lock()
	defer c.Unlock()
	return strings.Join(c.models, ",")
}

// useFallback은 prism-fake의 대체 모델을 Claude 형식의 모델로 정한다.
func useFallback(g *gateway) {
	g.findFallbacks = func(_ context.Context, alias, _ string) ([]model, error) {
		if alias == "prism-fake" {
			return []model{testModels["claude"]}, nil
		}
		return nil, nil
	}
}

func claudeAnswers(w http.ResponseWriter, stream bool) {
	if !stream {
		io.WriteString(w, `{"model":"claude-x","content":[{"type":"text","text":"대신 답함"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":2}}`)
		return
	}
	for _, event := range []string{
		`{"type":"message_start","message":{"id":"m","model":"claude-x"}}`,
		`{"type":"content_block_start","content_block":{"type":"text"}}`,
		`{"type":"content_block_delta","delta":{"type":"text_delta","text":"대신 답함"}}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}`,
		`{"type":"message_stop"}`,
	} {
		sendChunk(w, event)
	}
}

func TestRetryAndFallback(t *testing.T) {
	const same, other = "fake-model", "claude-x"
	status := func(code int, header ...string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			for i := 0; i < len(header); i += 2 {
				w.Header().Set(header[i], header[i+1])
			}
			w.WriteHeader(code)
			io.WriteString(w, `{"error":{"message":"bad"}}`)
		}
	}
	slow := func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
	dropped := func(w http.ResponseWriter, _ *http.Request) {
		sendChunk(w, `{"choices":[{"delta":{"role":"assistant","content":""}}]}`) // 첫 글자 전
		panic(http.ErrAbortHandler)
	}
	tests := []struct {
		name   string
		llm    http.HandlerFunc
		stream bool
		want   string // LLM이 받은 순서
		status int
	}{
		{"서버 오류는 1번 재시도한 뒤 대체 API", status(500), false, same + "," + same + "," + other, 200},
		{"스트리밍도 같음", status(503), true, same + "," + same + "," + other, 200},
		{"첫 글자 전에 끊김", dropped, true, same + "," + same + "," + other, 200},
		{"시간 초과는 바로 대체 API", slow, false, same + "," + other, 200},
		{"첫 글자가 늦음", slow, true, same + "," + other, 200},
		{"키 문제는 바로 대체 API", status(401), false, same + "," + other, 200},
		{"오래 기다려야 하는 한도 초과", status(429, "Retry-After", "60"), false, same + "," + other, 200},
		{"바로 풀리는 한도 초과", status(429, "Retry-After", "0"), false, same + "," + same + "," + other, 200},
		{"잘못된 요청은 다시 보내지 않음", status(400), false, same, 400},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			got := &calls{}
			url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
				if got.add(r) == other {
					claudeAnswers(w, tt.stream)
				} else {
					tt.llm(w, r)
				}
			}, 5*time.Second, useFallback, func(g *gateway) {
				g.firstTokenLimit, g.answerLimit = 100*time.Millisecond, 100*time.Millisecond
			})
			body := question
			if tt.stream {
				body = streamQuestion
			}
			resp := ask(t, t.Context(), url, body)
			answer, _ := io.ReadAll(resp.Body)
			if got.String() != tt.want {
				t.Errorf("호출 순서 = %s, 기대값 %s", got, tt.want)
			}
			if resp.StatusCode != tt.status || tt.status == 200 && (!strings.Contains(string(answer), "대신 답함") || strings.Contains(string(answer), "error")) {
				t.Errorf("응답 = %d %s", resp.StatusCode, answer)
			}
			e := nextLog(t, logs)
			if e.Attempts != strings.Count(tt.want, ",")+1 || e.Status != tt.status || tt.status == 200 && (e.Model.Name != other || e.ErrorCode != "") {
				t.Errorf("기록 = %+v", e)
			}
		})
	}
}

func TestLastModelRetriesTwice(t *testing.T) {
	for _, tt := range []struct {
		name, want string
		change     func(*gateway)
	}{
		{"대체 API가 없음", "fake-model,fake-model,fake-model", func(*gateway) {}},
		{"대체 API까지 실패", "fake-model,fake-model,claude-x,claude-x,claude-x", useFallback},
	} {
		got := &calls{}
		url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
			got.add(r)
			w.WriteHeader(500)
		}, 5*time.Second, tt.change)
		resp := ask(t, t.Context(), url, question)
		if nextLog(t, logs); resp.StatusCode != 502 || got.String() != tt.want {
			t.Errorf("%s: 응답 = %d, 호출 순서 = %s", tt.name, resp.StatusCode, got)
		}
	}
}

func TestFallbackSkipsModelThatCannotAnswer(t *testing.T) {
	got := &calls{}
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		got.add(r)
		w.WriteHeader(500)
	}, 5*time.Second, useFallback)
	resp := ask(t, t.Context(), url, strings.Replace(question, `{`, `{"response_format":{"type":"json_object"},`, 1))
	if strings.Contains(got.String(), "claude") || resp.StatusCode != 502 {
		t.Errorf("응답 = %d, 호출 순서 = %s", resp.StatusCode, got)
	}
	nextLog(t, logs)
}

func TestFailureReasonSurvivesUnconfiguredFallback(t *testing.T) {
	url, logs := startGateway(t, func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(500) }, 5*time.Second, useFallback, func(g *gateway) {
		delete(g.providers, "fake-claude")
	})
	body, _ := io.ReadAll(ask(t, t.Context(), url, question).Body)
	if e := nextLog(t, logs); e.ErrorCode != "provider_error" || !strings.Contains(string(body), "provider_error") {
		t.Errorf("응답 = %s, 기록 = %+v", body, e)
	}
}

func TestRestartAfterInterruption(t *testing.T) {
	for _, restart := range []bool{true, false} {
		got := &calls{}
		url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
			if got.add(r) == "claude-x" {
				claudeAnswers(w, true)
				return
			}
			sendChunk(w, textChunk)
			panic(http.ErrAbortHandler)
		}, 5*time.Second, useFallback)
		body := streamQuestion
		if restart {
			body = strings.Replace(body, `{`, `{"prism":{"restart":true},`, 1)
		}
		answer, _ := io.ReadAll(ask(t, t.Context(), url, body).Body)
		text := string(answer)
		e := nextLog(t, logs)
		if restart {
			old, signal, fresh := strings.Index(text, "안녕"), strings.Index(text, `"event":"restart"`), strings.Index(text, "대신 답함")
			if old < 0 || signal < old || fresh < signal || !strings.HasSuffix(text, "data: [DONE]\n\n") || got.String() != "fake-model,claude-x" || e.ErrorCode != "" {
				t.Errorf("응답 = %s\n호출 순서 = %s, 기록 = %+v", text, got, e)
			}
		} else if strings.Contains(text, "restart") || !strings.Contains(text, "stream_interrupted") || got.String() != "fake-model" || e.ErrorCode != "stream_interrupted" {
			t.Errorf("응답 = %s\n호출 순서 = %s", text, got)
		}
	}
}

func TestStoppedModelIsNotCalled(t *testing.T) {
	for _, fallback := range []bool{true, false} {
		got := &calls{}
		url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
			got.add(r)
			claudeAnswers(w, false)
		}, time.Second, func(g *gateway) {
			store, _ := newTestStore(t)
			g.health = newHealth(store, nil)
			g.health.states["fake/fake-model"] = "stopped:0:0"
			if fallback {
				useFallback(g)
			}
		})
		resp := ask(t, t.Context(), url, question)
		e := nextLog(t, logs)
		if fallback && (resp.StatusCode != 200 || got.String() != "claude-x") {
			t.Errorf("응답 = %d, 호출 순서 = %s", resp.StatusCode, got)
		}
		if !fallback && (resp.StatusCode != 503 || got.String() != "" || e.ErrorCode != "no_provider_available" || e.Attempts != 0) {
			t.Errorf("응답 = %d, 호출 순서 = %s, 기록 = %+v", resp.StatusCode, got, e)
		}
	}
}

// 요청이 끝난 방식마다 예산에서 얼마를 뺐는지 확인한다. prism-fake의 최대 비용은 $0.017 정도다.
func TestChargesBudget(t *testing.T) {
	ok := `{"choices":[{"message":{"content":"네"}}],"usage":{"prompt_tokens":1000,"completion_tokens":500}}`
	tests := []struct {
		name     string
		llm      func(w http.ResponseWriter, r *http.Request, call int)
		min, max money
	}{
		{"실제 비용만", func(w http.ResponseWriter, _ *http.Request, _ int) { io.WriteString(w, ok) }, 200_000, 200_000},
		{"거부하면 0", func(w http.ResponseWriter, _ *http.Request, _ int) { w.WriteHeader(500) }, 0, 0},
		{"재시도 뒤 성공", func(w http.ResponseWriter, _ *http.Request, call int) {
			if call == 1 {
				w.WriteHeader(500)
				return
			}
			io.WriteString(w, ok)
		}, 200_000, 200_000},
		{"시간 초과면 최대 비용", func(_ http.ResponseWriter, r *http.Request, _ int) { <-r.Context().Done() }, 1_600_000, 1_900_000},
		{"사용량이 없으면 최대 비용", func(w http.ResponseWriter, _ *http.Request, _ int) { io.WriteString(w, `{"choices":[]}`) }, 1_600_000, 1_900_000},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := &calls{}
			g, logs := directGateway(t, func(w http.ResponseWriter, r *http.Request) {
				got.add(r)
				tt.llm(w, r, len(got.models))
			})
			chatDirectly(g, testCaller(dollar), question)
			e := nextLog(t, logs)
			if e.Budget == nil || *e.Budget < tt.min || *e.Budget > tt.max {
				t.Fatalf("예산에서 뺀 금액 = %v", e.Budget)
			}
			if b := g.budget.(*memBudget); b.held != 0 || b.spent != *e.Budget {
				t.Errorf("장부의 사용액 = %s, 예약 = %s, 기록 = %v", b.spent, b.held, *e.Budget)
			}
		})
	}
}

// directGateway는 팀의 한도를 직접 넣어 볼 수 있는 Gateway를 만든다.
func directGateway(t *testing.T, llm http.HandlerFunc) (*gateway, chan requestLog) {
	t.Helper()
	var made *gateway
	_, logs := startGateway(t, llm, 5*time.Second, useFallback, func(g *gateway) {
		l, _ := newTestLimits(t)
		g.limits, g.answerLimit, made = l, 100*time.Millisecond, g
		g.findFallbacks = func(context.Context, string, string) ([]model, error) { return nil, nil }
	})
	return made, logs
}

func TestOverBudget(t *testing.T) {
	tests := []struct {
		name, onLimit string
		budget        money // prism-fake의 최대 비용은 $0.017 정도다
		lowCost       string
		status        int
		model, err    string
	}{
		{"차단: 100%까지 원래 모델", "block", 2_000_000, "claude", 200, "fake-model", ""},
		{"차단: 넘으면 거부", "block", 1, "claude", 402, "", "budget_exceeded"},
		{"전환: 80%까지 원래 모델", "downgrade", 2_600_000, "claude", 200, "fake-model", ""},
		{"전환: 80%를 넘으면 저비용 모델", "downgrade", 2_000_000, "claude", 200, "claude-x", ""},
		{"전환: 저비용 모델도 100%를 넘으면 거부", "downgrade", 1, "prism-fake", 402, "", "budget_exceeded"},
		{"전환: 저비용 모델을 못 찾으면 100%까지 원래 모델", "downgrade", 2_000_000, "db-down", 200, "fake-model", ""},
		{"전환: 못 찾아도 100%는 지킴", "downgrade", 1, "db-down", 402, "", "budget_exceeded"},
		{"알림만: 계속 사용", "notify", 1, "claude", 200, "fake-model", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := &calls{}
			g, logs := directGateway(t, func(w http.ResponseWriter, r *http.Request) {
				if got.add(r) == "claude-x" {
					claudeAnswers(w, false)
				} else {
					io.WriteString(w, `{"choices":[]}`)
				}
			})
			c := testCaller(tt.budget)
			c.Limits.OnLimit, c.Limits.LowCostAlias = tt.onLimit, tt.lowCost
			w := chatDirectly(g, c, question)
			e := nextLog(t, logs)
			if w.Code != tt.status || got.String() != tt.model || e.ErrorCode != tt.err || e.Model.Name != tt.model || e.Status != tt.status {
				t.Errorf("응답 = %d %s, 호출 순서 = %s, 기록 = %+v", w.Code, w.Body, got, e)
			}
		})
	}
}

func TestRejectsUnpredictableCostWhenBudgetHasCap(t *testing.T) {
	image := `{"model":"prism-fake","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.com/a.png"}}]}]}`
	for onLimit, want := range map[string]int{"block": 400, "downgrade": 400, "notify": 200} {
		g, logs := directGateway(t, func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, `{"choices":[]}`) })
		c := testCaller(dollar)
		c.Limits.OnLimit = onLimit
		if w := chatDirectly(g, c, image); w.Code != want {
			t.Errorf("%s: 응답 = %d %s", onLimit, w.Code, w.Body)
		}
		nextLog(t, logs)
		c.Limits.Service = dollars(1) // 알림만 받는 팀이어도 서비스에 한도가 있으면 지켜야 한다
		if w := chatDirectly(g, c, image); w.Code != 400 {
			t.Errorf("%s, 서비스 한도 있음: 응답 = %d %s", onLimit, w.Code, w.Body)
		}
		nextLog(t, logs)
	}
}
