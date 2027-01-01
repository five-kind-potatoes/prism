package main

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

// talk은 지시문 하나와 질문 n개의 대화다. 질문마다 도구를 한 번 부른다.
func talk(n int) json.RawMessage {
	messages := []object{{"role": "system", "content": "지시"}}
	for i := 1; i <= n; i++ {
		messages = append(messages, object{"role": "user", "content": fmt.Sprintf("질문%d", i)})
		if i < n {
			messages = append(messages,
				object{"role": "assistant", "content": nil, "tool_calls": []object{{"id": fmt.Sprint(i), "type": "function", "function": object{"name": "f", "arguments": "{}"}}}},
				object{"role": "tool", "tool_call_id": fmt.Sprint(i), "content": "결과"},
				object{"role": "assistant", "content": fmt.Sprintf("답%d", i)})
		}
	}
	raw, _ := json.Marshal(messages)
	return raw
}

func TestTrimTurns(t *testing.T) {
	for _, tt := range []struct{ turns, keep, drop int }{
		{1, 10, 0}, {19, 10, 0}, {20, 10, 10}, {29, 10, 10}, {30, 10, 20}, {5, 0, 0},
	} {
		raw := talk(tt.turns)
		got, dropped := trimTurns(raw, tt.keep)
		if dropped != tt.drop {
			t.Errorf("질문 %d개에서 %d개를 뺐다. 기대값 %d", tt.turns, dropped, tt.drop)
		}
		if dropped == 0 {
			if string(got) != string(raw) {
				t.Errorf("빼지 않았는데 대화가 바뀌었다: %s", got)
			}
			continue
		}
		var messages []struct{ Role, Content string }
		json.Unmarshal(got, &messages)
		if messages[0].Role != "system" || !strings.HasPrefix(messages[0].Content, "지시\n\n[Prism 안내]") {
			t.Errorf("지시문 = %+v", messages[0])
		}
		if want := fmt.Sprintf("질문%d", dropped+1); messages[1].Role != "user" || messages[1].Content != want {
			t.Errorf("첫 질문 = %+v, 기대값 %s", messages[1], want)
		}
		if last := messages[len(messages)-1].Content; last != fmt.Sprintf("질문%d", tt.turns) {
			t.Errorf("마지막 질문 = %s", last)
		}
		if _, _, _, err := claudeMessages(got); err != nil {
			t.Error(err)
		}
	}
}

// 다음에 뺄 때까지는 보낸 대화의 앞부분이 그대로여야 프롬프트 캐싱이 이어진다.
func TestTrimKeepsPrefix(t *testing.T) {
	before, _ := trimTurns(talk(20), 10)
	after, _ := trimTurns(talk(21), 10)
	if !strings.HasPrefix(string(after), strings.TrimSuffix(string(before), "]")) {
		t.Errorf("앞부분이 달라졌다\n%s\n%s", before, after)
	}
}

func TestTrimWithoutInstruction(t *testing.T) {
	for _, first := range []string{``, `{"role":"system","content":[{"type":"text","text":"지시"}]},`} {
		raw := `[` + first + strings.Repeat(`{"role":"user","content":"가"},{"role":"assistant","content":"나"},`, 19) + `{"role":"user","content":"끝"}]`
		got, dropped := trimTurns(json.RawMessage(raw), 10)
		if dropped != 10 || strings.Count(string(got), "[Prism 안내]") != 1 || !strings.HasPrefix(string(got), `[{"content"`) {
			t.Errorf("뺀 수 = %d, 대화 = %s", dropped, got)
		}
	}
	if got, dropped := trimTurns(json.RawMessage(`"글"`), 10); dropped != 0 || string(got) != `"글"` {
		t.Errorf("형식이 틀린 대화를 바꿨다: %s", got)
	}
}
