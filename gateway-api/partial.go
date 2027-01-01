package main

import (
	"bytes"
	"encoding/json"
)

// partialAnswer는 스트리밍 답변이 도중에 끊겼을 때 비용을 어림하려고 모으는 값이다. 호출마다 새로 만든다.
// 공급사는 사용량을 답변의 맨 끝에 알려주므로, 끊기면 정확한 비용을 알 수 없다.
type partialAnswer struct {
	canSee bool         // 글로 보이지 않는 추론이 있는지 알 수 있는 호출인지
	hidden bool         // 추론 등 길이를 알 수 없는 출력이 있었다
	bytes  int          // 지금까지 받은 글과 도구 호출의 바이트 수
	input  *claudeUsage // Claude가 답변을 시작할 때 알려준 입력 토큰
}

// newPartialAnswer는 이 호출의 비용을 받은 글로 어림해도 되는지 정한다.
// OpenAI의 추론 토큰은 요금이 나오지만 조각에는 보이지 않으므로, 추론을 끈 요청만 어림한다.
// Gemini와 사내 LLM도 추론했는지 확실하지 않아 어림하지 않는다.
func newPartialAnswer(p provider, m model, req chatRequest) partialAnswer {
	if _, ok := p.adapter().(claudeAdapter); ok {
		return partialAnswer{canSee: true} // 추론하면 thinking 조각이 온다
	}
	if m.Provider == "fake" {
		return partialAnswer{canSee: true}
	}
	var effort string
	if raw := req.fields["reasoning_effort"]; !isNull(raw) {
		json.Unmarshal(raw, &effort)
	} else if needsNoReasoningForTools(m) && !isNull(req.fields["tools"]) {
		effort = "none" // openAIBody가 이 값을 넣어 보낸다
	}
	return partialAnswer{canSee: m.Provider == "openai" && effort == "none"}
}

// seeRaw는 공급사가 보낸 조각에서 Claude의 입력 토큰과 추론 여부를 읽는다. 다른 공급사의 조각에는 이 이름이 없다.
func (a *partialAnswer) seeRaw(data []byte) {
	if !bytes.Contains(data, []byte(`"message_start"`)) && !bytes.Contains(data, []byte(`"content_block_start"`)) {
		return
	}
	var event struct {
		Type    string `json:"type"`
		Message struct {
			Usage *claudeUsage `json:"usage"`
		} `json:"message"`
		ContentBlock struct {
			Type string `json:"type"`
		} `json:"content_block"`
	}
	if json.Unmarshal(data, &event) != nil {
		return
	}
	switch event.Type {
	case "message_start":
		a.input = event.Message.Usage
	case "content_block_start":
		if t := event.ContentBlock.Type; t != "text" && t != "tool_use" {
			a.hidden = true
		}
	}
}

// seeText는 서비스에 보낼 조각에 담긴 글과 도구 호출의 길이를 더한다.
func (a *partialAnswer) seeText(part chunk) {
	for _, choice := range part.Choices {
		a.bytes += len(choice.Delta.Content) + len(choice.Delta.Refusal)
		for _, call := range choice.Delta.ToolCalls {
			a.bytes += len(call)
		}
	}
}

// cost는 끊긴 호출의 비용을 실제보다 적지 않게 어림한다. 어림할 수 없으면 최대 비용(most)이다.
// 토큰 하나는 1바이트보다 작지 않으므로, 받은 글의 바이트 수를 출력 토큰 수로 본다.
func (a partialAnswer) cost(p price, bodyBytes int, most money) money {
	if !a.canSee || a.hidden || a.bytes == 0 {
		return most
	}
	guess := p.maxCostFor(bodyBytes, a.bytes, 1)
	if a.input != nil && a.input.unified().PromptTokens > 0 {
		u := a.input.unified()
		u.CompletionTokens = a.bytes
		guess = p.cost(u)
	}
	return min(guess, most)
}
