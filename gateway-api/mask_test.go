package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

// checkFixed는 DB 없이 기본 가드레일로 검사한다.
func checkFixed(_ context.Context, req *chatRequest) (*mask, error) {
	return maskRequest(req, defaultGuards)
}

func maskBody(t *testing.T, body string) (chatRequest, *mask, error) {
	t.Helper()
	req, err := parseChat([]byte(body))
	if err != nil {
		t.Fatal(err)
	}
	m, err := maskRequest(&req, defaultGuards)
	return req, m, err
}

func userSays(text string) string {
	content, _ := json.Marshal(text)
	return `{"model":"a","messages":[{"role":"user","content":` + string(content) + `}]}`
}

func TestMaskRequest(t *testing.T) {
	tests := []struct{ name, in, want string }{
		{"같은 번호는 같은 이름표", `[{"role":"user","content":"010-1234-5678, 010-2222-3333, 010-1234-5678"}]`,
			`[{"role":"user","content":"[전화번호_1], [전화번호_2], [전화번호_1]"}]`},
		{"직접 적은 이름표는 건너뜀", `[{"role":"user","content":"[전화번호_1]은 010-1234-5678"}]`,
			`[{"role":"user","content":"[전화번호_1]은 [전화번호_2]"}]`},
		{"나머지는 순서까지 그대로", `[{"role":"user",  "z":1.50, "content":[{"type":"text","text":"<b>&010-1234-5678"}], "a":null}]`,
			`[{"role":"user",  "z":1.50, "content":[{"type":"text","text":"<b>&[전화번호_1]"}], "a":null}]`},
		{"도구 인자", `[{"role":"assistant","tool_calls":[{"function":{"arguments":"{\"phone\": \"010-1234-5678\"}"}}]}]`,
			`[{"role":"assistant","tool_calls":[{"function":{"arguments":"{\"phone\": \"[전화번호_1]\"}"}}]}]`},
		{"글자 코드로 적은 도구 결과", `[{"role":"tool","content":"{\"m\":\"\\uc804\\ud654010-1234-5678\"}"}]`,
			`[{"role":"tool","content":"{\"m\":\"전화[전화번호_1]\"}"}]`},
		{"숫자로 적은 계좌번호", `[{"role":"tool","content":"{\"은행\":\"국민\",\"번호\":12345678901234}"}]`,
			`[{"role":"tool","content":"{\"은행\":\"국민\",\"번호\":\"[계좌번호_1]\"}"}]`},
		{"앞 메시지의 단어", `[{"role":"assistant","content":"계좌번호는요?"},{"role":"user","content":"12345678901234"}]`,
			`[{"role":"assistant","content":"계좌번호는요?"},{"role":"user","content":"[계좌번호_1]"}]`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req, _, err := maskBody(t, `{"model":"a","messages":`+tt.in+`}`)
			if err != nil || string(req.fields["messages"]) != tt.want {
				t.Errorf("오류 = %v\n결과   = %s\n기대값 = %s", err, req.fields["messages"], tt.want)
			}
		})
	}

	req, _, err := maskBody(t, `{"model":"a","messages":[{"role":"user","content":"안녕"}],"tools":[{"function":{"description":"문의 02-123-4567"}}]}`)
	if err != nil || !strings.Contains(string(req.fields["tools"]), "[전화번호_1]") {
		t.Errorf("도구 설명을 가리지 않았다: %s", req.fields["tools"])
	}
}

func TestMaskRequestBlocks(t *testing.T) {
	_, m, err := maskBody(t, userSays("900101-1234567, 4111 1111 1111 1111, 010-1234-5678"))
	var blocked errBlocked
	if !errors.As(err, &blocked) || strings.Join(blocked.kinds, ",") != "주민등록번호,카드번호" || m.Counts[kindPhone] != 1 {
		t.Errorf("오류 = %v, 개수 = %v", err, m.Counts)
	}
	for _, label := range []string{"task", "prompt_version", "user"} {
		body := strings.Replace(userSays("안녕"), `{`, `{"prism":{"`+label+`":"010-1234-5678"},`, 1)
		if _, _, err := maskBody(t, body); !errors.Is(err, errNumberInLabel) {
			t.Errorf("%s: 오류 = %v", label, err)
		}
	}
}

func TestRestore(t *testing.T) {
	_, m, err := maskBody(t, userSays("010-1234-5678과 110-123-456789"))
	if err != nil {
		t.Fatal(err)
	}
	const number = "010-1234-5678"
	escaped := `[\uC804\uD654\uBC88\uD638_1]`
	tests := []struct{ in, want string }{
		{"[전화번호_1]입니다", number + "입니다"},
		{"[[전화번호_1]] [계좌번호_1]", "[" + number + "] 110-123-456789"},
		{escaped, number},
		{"[참고] [전화번호_9] [전화번호 1] 끝 [전화", "[참고] [전화번호_9] [전화번호 1] 끝 [전화"},
	}
	for _, tt := range tests {
		if out, held := m.restore(tt.in, true); out != tt.want || held != "" {
			t.Errorf("%q → %q, 보관 %q", tt.in, out, held)
		}
		// 어느 자리에서 나뉘어 와도 결과가 같아야 한다
		for size := 1; size < 8; size++ {
			got, held := "", ""
			for runes := []rune(tt.in); len(runes) > 0; {
				n := min(size, len(runes))
				var out string
				out, held = m.restore(held+string(runes[:n]), false)
				got, runes = got+out, runes[n:]
			}
			if got+held != tt.want {
				t.Errorf("%d글자씩 %q → %q", size, tt.in, got+held)
			}
		}
	}
	if out, held := m.restore("바로 보낼 글 [", false); out != "바로 보낼 글 " || held != "[" {
		t.Errorf("보낸 글 = %q, 보관 = %q", out, held)
	}
	if out, held := m.restore("[참", false); out != "[참" || held != "" {
		t.Errorf("이름표가 아닌 글을 보관했다: %q %q", out, held)
	}
}

const maskedQuestion = `{"model":"MODEL","stream":STREAM,"messages":[{"role":"user","content":"010-1234-5678로 연락"}]}`

// 두 공급사의 형식에서 LLM에는 이름표만 가고, 서비스는 번호를 받는지 확인한다.
func TestMaskingBothProviders(t *testing.T) {
	answers := map[string][]string{
		"prism-fake/false": {`{"choices":[{"message":{"content":"[전화번호_1]입니다","tool_calls":[{"function":{"arguments":"{\"p\":\"[전화번호_1]\"}"}}]}}]}`},
		"claude/false":     {`{"content":[{"type":"text","text":"[전화번호_1]입니다"},{"type":"tool_use","id":"t","name":"send","input":{"p":"[전화번호_1]"}}],"stop_reason":"tool_use"}`},
		"prism-fake/true": {
			`{"choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`,
			`{"choices":[{"index":0,"delta":{"content":"[전화"},"finish_reason":null}]}`,
			`{"choices":[{"index":0,"delta":{"content":"번호_"},"finish_reason":null}]}`,
			`{"choices":[{"index":0,"delta":{"content":"1]입니다"},"finish_reason":null}]}`,
			`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t","type":"function","function":{"name":"send","arguments":"{\"p\":\"[전"}}]},"finish_reason":null}]}`,
			`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"화번호_1]\"}"}}]},"finish_reason":null}]}`,
			`{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}`, `[DONE]`,
		},
		"claude/true": {
			`{"type":"message_start","message":{"id":"m"}}`,
			`{"type":"content_block_start","content_block":{"type":"text"}}`,
			`{"type":"content_block_delta","delta":{"type":"text_delta","text":"[전화번"}}`,
			`{"type":"content_block_delta","delta":{"type":"text_delta","text":"호_1]입니다"}}`,
			`{"type":"content_block_start","content_block":{"type":"tool_use","id":"t","name":"send"}}`,
			`{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"{\"p\":\"["}}`,
			`{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"\\uc804\\ud6"}}`,
			`{"type":"content_block_delta","delta":{"type":"input_json_delta","partial_json":"54\\ubc88\\ud638_1]\"}"}}`,
			`{"type":"message_delta","delta":{"stop_reason":"tool_use"}}`, `{"type":"message_stop"}`,
		},
	}
	for name, answer := range answers {
		t.Run(name, func(t *testing.T) {
			model, stream, _ := strings.Cut(name, "/")
			url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				if strings.Contains(string(body), "1234") || !strings.Contains(string(body), "[전화번호_1]로 연락") {
					t.Errorf("LLM이 받은 요청 = %s", body)
				}
				for _, piece := range answer {
					if stream == "true" {
						sendChunk(w, piece)
					} else {
						io.WriteString(w, piece)
					}
				}
			}, time.Second)
			resp := ask(t, t.Context(), url, strings.NewReplacer("MODEL", model, "STREAM", stream).Replace(maskedQuestion))
			body, _ := io.ReadAll(resp.Body)

			var text, arguments string
			for _, line := range strings.Split(string(body), "\n") {
				type part struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Function struct{ Arguments string } `json:"function"`
					} `json:"tool_calls"`
				}
				var parsed struct {
					Choices []struct{ Message, Delta part } `json:"choices"`
				}
				json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &parsed)
				for _, choice := range parsed.Choices {
					for _, p := range []part{choice.Message, choice.Delta} {
						text += p.Content
						for _, call := range p.ToolCalls {
							arguments += call.Function.Arguments
						}
					}
				}
			}
			if text != "010-1234-5678입니다" || arguments != `{"p":"010-1234-5678"}` {
				t.Errorf("글 = %q, 인자 = %q\n%s", text, arguments, body)
			}
			if e := nextLog(t, logs); e.PersonalInfo[kindPhone] != 1 || e.ErrorCode != "" {
				t.Errorf("기록 = %+v", e)
			}
		})
	}
}

// 챗봇은 지난 대화를 함께 보내므로, 방금 보낸 메시지에서 가린 것만 알려야 한다
func TestTellsWhatItMasked(t *testing.T) {
	for last, want := range map[string]string{
		"010-1111-2222와 010-3333-4444, a@example.com": "이메일=1&전화번호=2",
		"아까 그 번호 010-9999-8888":                       "전화번호=1",
		"고마워":                                         "",
	} {
		address, _ := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
			io.WriteString(w, `{"choices":[{"message":{"content":"네"}}]}`)
		}, time.Second)
		resp := ask(t, t.Context(), address, `{"model":"prism-fake","messages":[{"role":"user","content":"010-9999-8888"},
			{"role":"assistant","content":"네"},{"role":"user","content":"`+last+`"}]}`)
		if got, _ := url.QueryUnescape(resp.Header.Get("X-Prism-Masked")); got != want {
			t.Errorf("%q: 알린 것 = %q, 기대 = %q", last, got, want)
		}
	}
}

func TestStreamSendsHeldTextBeforeFinish(t *testing.T) {
	url, _ := startGateway(t, func(w http.ResponseWriter, _ *http.Request) {
		sendChunk(w, `{"choices":[{"index":0,"delta":{"content":"끝 [전화"},"finish_reason":null}]}`)
		sendChunk(w, `{"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}`)
		sendChunk(w, "[DONE]")
	}, time.Second)
	body, _ := io.ReadAll(ask(t, t.Context(), url, strings.NewReplacer("MODEL", "prism-fake", "STREAM", "true").Replace(maskedQuestion)).Body)
	held, finish := bytes.Index(body, []byte(`"[전화"`)), bytes.Index(body, []byte(`"length"`))
	if held < 0 || finish < held {
		t.Errorf("응답 = %s", body)
	}
}

func TestChatNeverSendsWhatItMustNot(t *testing.T) {
	blocked := `{"model":"prism-fake","prism":{"user":"emp-1"},"messages":[{"role":"user","content":"900101-1234567"}]}`
	tests := []struct {
		name, body string
		status     int
		code       string
		change     func(*gateway)
		aliases    []string
		wantUser   string
	}{
		{"차단", blocked, 400, "personal_info_blocked", nil, nil, "emp-1"},
		{"검사 고장", question, 503, "privacy_check_unavailable", func(g *gateway) {
			g.check = func(context.Context, *chatRequest) (*mask, error) { return nil, errors.New("고장") }
		}, nil, ""},
		{"허용되지 않은 모델", question, 403, "model_not_allowed", nil, []string{"claude"}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			logs := make(chan requestLog, 1)
			g := &gateway{findModel: findTestModel, check: checkFixed, save: saveTo(logs)}
			if tt.change != nil {
				tt.change(g)
			}
			// providers와 client가 없으므로 LLM을 부르려 하면 다른 오류가 난다
			w := chatDirectly(g, caller{TeamID: 2, Aliases: tt.aliases}, tt.body)
			if w.Code != tt.status || !strings.Contains(w.Body.String(), tt.code) || strings.Contains(w.Body.String(), "1234567") {
				t.Errorf("응답 = %d %s", w.Code, w.Body)
			}
			if e := nextLog(t, logs); e.ErrorCode != tt.code || e.Status != tt.status || e.Model.Provider != "" || e.Prism.User != tt.wantUser {
				t.Errorf("기록 = %+v", e)
			}
		})
	}
}

func TestMaskRequestSurvivesPanic(t *testing.T) {
	req := chatRequest{fields: map[string]json.RawMessage{"messages": json.RawMessage(`["닫히지 않음`)}}
	if _, err := maskRequest(&req, defaultGuards); err == nil {
		t.Error("읽을 수 없는 요청을 통과시켰다")
	}
	if m, err := maskRequest(nil, defaultGuards); err == nil {
		t.Errorf("검사가 중단됐는데 통과시켰다: %v", m)
	}
}
