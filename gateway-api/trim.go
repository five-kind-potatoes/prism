package main

import (
	"encoding/json"
	"slices"
	"strings"
)

// trimNotice는 앞부분을 뺐다는 것을 AI에 알린다. 없으면 뺀 내용을 물었을 때 지어낼 수 있다.
const trimNotice = "[Prism 안내] 대화가 길어져 오래된 앞부분은 빼고 보냈습니다. 지금 보이지 않는 내용을 물으면 추측하지 말고, 그 내용을 다시 알려 달라고 하세요."

// trimTurns는 긴 대화에서 오래된 질문과 답변을 뺀다. keep은 남길 질문 수이고, 뺀 질문 수를 함께 돌려준다.
//
// 질문이 올 때마다 하나씩 빼면 매번 앞부분이 달라져 프롬프트 캐싱이 깨지고, 줄이지 않을 때보다 비싸진다.
// 그래서 keep의 두 배가 되면 keep개를 한꺼번에 뺀다. 보내는 질문은 늘 keep개 이상, keep의 두 배 미만이다.
// 지시문은 빼지 않는다. 질문 하나에 딸린 답변, 도구 호출과 결과는 함께 빼거나 함께 남긴다.
func trimTurns(raw json.RawMessage, keep int) (json.RawMessage, int) {
	var messages []json.RawMessage
	if keep < 1 || json.Unmarshal(raw, &messages) != nil {
		return raw, 0
	}
	roles := make([]string, len(messages))
	var turns []int // 질문이 시작하는 자리
	before := ""
	for i, message := range messages {
		var m struct {
			Role string `json:"role"`
		}
		if json.Unmarshal(message, &m) != nil {
			return raw, 0
		}
		roles[i] = m.Role
		if isInstruction(m.Role) {
			continue
		}
		if m.Role == "user" && before != "user" {
			turns = append(turns, i)
		}
		before = m.Role
	}
	drop := max(len(turns)-keep, 0) / keep * keep
	if drop == 0 {
		return raw, 0
	}

	kept := []json.RawMessage{}
	noted := false
	for i, message := range messages {
		if i < turns[drop] && !isInstruction(roles[i]) {
			continue
		}
		if !noted && isInstruction(roles[i]) {
			message, noted = withNotice(message)
		}
		kept = append(kept, message)
	}
	if !noted {
		notice, _ := json.Marshal(object{"role": "system", "content": trimNotice})
		kept = slices.Insert(kept, 0, json.RawMessage(notice))
	}
	out, err := json.Marshal(kept)
	if err != nil {
		return raw, 0
	}
	return out, drop
}

func isInstruction(role string) bool { return role == "system" || role == "developer" }

// withNotice는 지시문 끝에 안내를 붙인다. 지시문을 하나만 받는 모델이 있어 따로 넣지 않는다.
func withNotice(message json.RawMessage) (json.RawMessage, bool) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(message, &fields) != nil {
		return message, false
	}
	var text string
	var parts []json.RawMessage
	switch {
	case json.Unmarshal(fields["content"], &text) == nil:
		fields["content"], _ = json.Marshal(strings.TrimSpace(text + "\n\n" + trimNotice))
	case json.Unmarshal(fields["content"], &parts) == nil:
		part, _ := json.Marshal(object{"type": "text", "text": trimNotice})
		fields["content"], _ = json.Marshal(append(parts, part))
	default:
		return message, false
	}
	out, err := json.Marshal(fields)
	return out, err == nil
}
