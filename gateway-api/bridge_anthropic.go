package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// anthropicBridge는 Claude Code(/v1/messages) 요청을 Prism 통합 providerAdapter(vLLM·Gemini·OpenAI 등)로
// 변환해 호출하고, 결과를 다시 Anthropic Messages 형식(JSON/SSE)으로 돌려준다.
func anthropicBridge() *nativeBridge {
	return &nativeBridge{
		toChatRequest:    anthropicToChatRequest,
		fromChatAnswer:   openAIToAnthropicAnswer,
		newStreamEmitter: func(alias string) chatToNativeStream { return newAnthropicBridgeEmitter(alias) },
	}
}

// anthropicToChatRequest는 Anthropic Messages 요청 본문을 OpenAI Chat Completions chatRequest로 변환한다.
func anthropicToChatRequest(req nativeRequest, target model) (chatRequest, error) {
	fields := map[string]json.RawMessage{}
	fields["model"], _ = json.Marshal(req.Alias)
	if req.Stream {
		fields["stream"] = json.RawMessage("true")
	}
	// Anthropic API는 max_tokens가 필수라 Claude Code가 큰 값(16000~32000)을 항상 보낸다.
	// 사내 vLLM(local)은 남은 컨텍스트보다 큰 상한을 거부하므로 local에는 생략해 vllmAdapter에 맡긴다.
	if raw := req.Fields["max_tokens"]; !isNull(raw) && target.Provider != "local" {
		fields["max_completion_tokens"] = raw
	}
	for _, key := range []string{"temperature", "top_p"} {
		if raw := req.Fields[key]; !isNull(raw) {
			fields[key] = raw
		}
	}
	if raw := req.Fields["stop_sequences"]; !isNull(raw) {
		fields["stop"] = raw
	}

	var outMsgs []object
	if sys := extractAnthropicText(req.Fields["system"]); sys != "" {
		outMsgs = append(outMsgs, object{"role": "system", "content": sys})
	}

	var inMsgs []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if err := json.Unmarshal(req.Fields["messages"], &inMsgs); err != nil {
		return chatRequest{}, unsupported("messages 형식이 올바르지 않습니다")
	}
	for _, msg := range inMsgs {
		role := msg.Role
		if role == "system" {
			if txt := extractAnthropicText(msg.Content); txt != "" {
				outMsgs = append(outMsgs, object{"role": "system", "content": txt})
			}
			continue
		}

		// content가 단순 문자열인 경우
		var plain string
		if json.Unmarshal(msg.Content, &plain) == nil {
			if strings.TrimSpace(plain) != "" {
				outMsgs = append(outMsgs, object{"role": role, "content": plain})
			}
			continue
		}

		// content가 블록 배열인 경우
		var blocks []struct {
			Type      string          `json:"type"`
			Text      string          `json:"text"`
			ID        string          `json:"id"`
			Name      string          `json:"name"`
			Input     json.RawMessage `json:"input"`
			ToolUseID string          `json:"tool_use_id"`
			Content   json.RawMessage `json:"content"`
		}
		if err := json.Unmarshal(msg.Content, &blocks); err != nil {
			return chatRequest{}, unsupported("messages.content 형식이 올바르지 않습니다")
		}

		switch role {
		case "user":
			var userTexts []string
			for _, b := range blocks {
				switch b.Type {
				case "text":
					if strings.TrimSpace(b.Text) != "" {
						userTexts = append(userTexts, b.Text)
					}
				case "tool_result":
					// OpenAI/Gemini는 도구 실행 결과를 별도의 role:"tool" 메시지로 받는다
					resText := extractAnthropicText(b.Content)
					outMsgs = append(outMsgs, object{
						"role":         "tool",
						"tool_call_id": b.ToolUseID,
						"content":      resText,
					})
				}
			}
			if len(userTexts) > 0 {
				outMsgs = append(outMsgs, object{"role": "user", "content": strings.Join(userTexts, "\n")})
			}
		case "assistant":
			var texts []string
			var calls []object
			for _, b := range blocks {
				switch b.Type {
				case "text":
					if strings.TrimSpace(b.Text) != "" {
						texts = append(texts, b.Text)
					}
				case "tool_use":
					args := strings.TrimSpace(string(b.Input))
					if args == "" || args == "null" {
						args = "{}"
					}
					calls = append(calls, object{
						"id":   b.ID,
						"type": "function",
						"function": object{
							"name":      b.Name,
							"arguments": args,
						},
					})
				}
			}
			if len(texts) > 0 || len(calls) > 0 {
				m := object{"role": "assistant"}
				if len(texts) > 0 {
					m["content"] = strings.Join(texts, "\n")
				} else {
					m["content"] = nil
				}
				if len(calls) > 0 {
					m["tool_calls"] = calls
				}
				outMsgs = append(outMsgs, m)
			}
		}
	}
	if len(outMsgs) == 0 {
		return chatRequest{}, unsupported("messages에 변환할 대화 내용이 없습니다")
	}
	fields["messages"], _ = json.Marshal(outMsgs)

	if rawTools := req.Fields["tools"]; !isNull(rawTools) {
		var inTools []struct {
			Type        string          `json:"type"`
			Name        string          `json:"name"`
			Description string          `json:"description"`
			InputSchema json.RawMessage `json:"input_schema"`
		}
		if json.Unmarshal(rawTools, &inTools) == nil {
			var openAITools []object
			for _, t := range inTools {
				if t.Name == "" || (t.Type != "" && t.Type != "custom") {
					continue // Anthropic 서버사이드 전용 툴 등은 건너뛴다
				}
				fn := object{"name": t.Name}
				if t.Description != "" {
					fn["description"] = t.Description
				}
				if p := bytes.TrimSpace(t.InputSchema); !isNull(p) {
					fn["parameters"] = json.RawMessage(p)
				} else {
					fn["parameters"] = object{"type": "object", "properties": object{}}
				}
				openAITools = append(openAITools, object{"type": "function", "function": fn})
			}
			if len(openAITools) > 0 {
				fields["tools"], _ = json.Marshal(openAITools)
			}
		}
	}

	if rawChoice := req.Fields["tool_choice"]; !isNull(rawChoice) && fields["tools"] != nil {
		var tc struct {
			Type string `json:"type"`
			Name string `json:"name"`
		}
		if json.Unmarshal(rawChoice, &tc) == nil {
			switch tc.Type {
			case "auto":
				fields["tool_choice"] = json.RawMessage(`"auto"`)
			case "any":
				fields["tool_choice"] = json.RawMessage(`"required"`)
			case "none":
				fields["tool_choice"] = json.RawMessage(`"none"`)
			case "tool":
				if tc.Name != "" {
					fields["tool_choice"], _ = json.Marshal(object{"type": "function", "function": object{"name": tc.Name}})
				}
			}
		}
	}

	return chatRequest{
		Alias:     req.Alias,
		Stream:    req.Stream,
		MaxTokens: req.MaxTokens,
		Answers:   1,
		fields:    fields,
	}, nil
}

func extractAnthropicText(raw json.RawMessage) string {
	if isNull(raw) {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) == nil {
		var parts []string
		for _, b := range blocks {
			if (b.Type == "" || b.Type == "text") && b.Text != "" {
				parts = append(parts, b.Text)
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

func openAIFinishToAnthropic(reason string, hasTools bool) string {
	switch reason {
	case "tool_calls":
		return "tool_use"
	case "length":
		return "max_tokens"
	case "content_filter":
		return "refusal"
	default:
		if hasTools {
			return "tool_use"
		}
		return "end_turn"
	}
}

func anthropicUsageObject(u *usage) object {
	if u == nil {
		return object{"input_tokens": 0, "output_tokens": 0}
	}
	cached := u.PromptTokensDetails.CachedTokens
	written := u.PromptTokensDetails.CacheWriteTokens
	input := max(0, u.PromptTokens-cached-written)
	out := object{
		"input_tokens":  input,
		"output_tokens": u.CompletionTokens,
	}
	if cached > 0 {
		out["cache_read_input_tokens"] = cached
	}
	if written > 0 {
		out["cache_creation_input_tokens"] = written
	}
	return out
}

// openAIToAnthropicAnswer는 통합 OpenAI chat.completion 응답을 Anthropic message JSON으로 바꾼다.
func openAIToAnthropicAnswer(alias string, openAIJSON []byte, used *usage) ([]byte, error) {
	var in struct {
		ID      string `json:"id"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Content   string `json:"content"`
				ToolCalls []struct {
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(openAIJSON, &in); err != nil {
		return nil, err
	}
	id := in.ID
	if id == "" {
		id = "msg_prism"
	}
	content := []object{}
	finishReason := ""
	hasTools := false
	if len(in.Choices) > 0 {
		c0 := in.Choices[0]
		finishReason = c0.FinishReason
		if c0.Message.Content != "" {
			content = append(content, object{"type": "text", "text": c0.Message.Content})
		}
		for i, tc := range c0.Message.ToolCalls {
			hasTools = true
			callID := tc.ID
			if callID == "" {
				callID = fmt.Sprintf("toolu_prism_%d", i+1)
			}
			var input any = object{}
			if trimmed := strings.TrimSpace(tc.Function.Arguments); len(trimmed) > 0 && json.Valid([]byte(trimmed)) {
				input = json.RawMessage(trimmed)
			}
			content = append(content, object{
				"type":  "tool_use",
				"id":    callID,
				"name":  tc.Function.Name,
				"input": input,
			})
		}
	}
	if len(content) == 0 {
		content = append(content, object{"type": "text", "text": ""})
	}
	return json.Marshal(object{
		"id":            id,
		"type":          "message",
		"role":          "assistant",
		"model":         alias,
		"content":       content,
		"stop_reason":   openAIFinishToAnthropic(finishReason, hasTools),
		"stop_sequence": nil,
		"usage":         anthropicUsageObject(used),
	})
}

// anthropicBridgeEmitter는 통합 OpenAI 스트림 조각을 Anthropic SSE 이벤트 시퀀스로 변환한다.
type anthropicBridgeEmitter struct {
	alias        string
	msgID        string
	started      bool
	nextBlockIdx int
	openBlockIdx int
	textBlockIdx int
	toolBlocks   map[int]int // OpenAI tool index → Anthropic content block index
	hasTools     bool
	finishReason string
	used         *usage
}

func newAnthropicBridgeEmitter(alias string) *anthropicBridgeEmitter {
	return &anthropicBridgeEmitter{
		alias:        alias,
		openBlockIdx: -1,
		textBlockIdx: -1,
		toolBlocks:   map[int]int{},
	}
}

func (e *anthropicBridgeEmitter) usage() *usage { return e.used }

func (e *anthropicBridgeEmitter) emit(piece []byte) (out []sseEvent, hasContent bool, done bool, errMsg string, err error) {
	if string(piece) == "[DONE]" {
		out = append(out, e.ensureStart()...)
		out = append(out, e.closeOpenBlock()...)
		deltaData, _ := json.Marshal(object{
			"type":  "message_delta",
			"delta": object{"stop_reason": openAIFinishToAnthropic(e.finishReason, e.hasTools), "stop_sequence": nil},
			"usage": anthropicUsageObject(e.used),
		})
		out = append(out, sseEvent{Event: "message_delta", Data: deltaData})
		out = append(out, sseEvent{Event: "message_stop", Data: []byte(`{"type":"message_stop"}`)})
		return out, false, true, "", nil
	}

	var part struct {
		ID      string          `json:"id"`
		Error   json.RawMessage `json:"error"`
		Usage   *usage          `json:"usage"`
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Delta        struct {
				Content   string `json:"content"`
				ToolCalls []struct {
					Index    int    `json:"index"`
					ID       string `json:"id"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(piece, &part); err != nil {
		return nil, false, false, "", err
	}
	if len(part.Error) > 0 && string(part.Error) != "null" {
		return nil, false, false, "LLM 공급사에서 오류가 발생했습니다", nil
	}
	if part.ID != "" && e.msgID == "" {
		e.msgID = part.ID
	}
	if part.Usage != nil {
		e.used = part.Usage
	}
	if len(part.Choices) == 0 {
		return nil, false, false, "", nil
	}

	c0 := part.Choices[0]
	if c0.FinishReason != "" {
		e.finishReason = c0.FinishReason
	}

	if c0.Delta.Content != "" {
		hasContent = true
		out = append(out, e.ensureStart()...)
		if e.textBlockIdx == -1 {
			out = append(out, e.closeOpenBlock()...)
			e.textBlockIdx = e.nextBlockIdx
			e.openBlockIdx = e.textBlockIdx
			e.nextBlockIdx++
			startData, _ := json.Marshal(object{
				"type":          "content_block_start",
				"index":         e.textBlockIdx,
				"content_block": object{"type": "text", "text": ""},
			})
			out = append(out, sseEvent{Event: "content_block_start", Data: startData})
		}
		out = append(out, makeAnthropicDeltaEvent(e.textBlockIdx, "text_delta", c0.Delta.Content))
	}

	for _, tc := range c0.Delta.ToolCalls {
		hasContent = true
		out = append(out, e.ensureStart()...)
		e.hasTools = true
		blockIdx, exists := e.toolBlocks[tc.Index]
		if !exists {
			out = append(out, e.closeOpenBlock()...)
			blockIdx = e.nextBlockIdx
			e.toolBlocks[tc.Index] = blockIdx
			e.openBlockIdx = blockIdx
			e.nextBlockIdx++
			callID := tc.ID
			if callID == "" {
				callID = fmt.Sprintf("toolu_prism_%d", blockIdx+1)
			}
			startData, _ := json.Marshal(object{
				"type":          "content_block_start",
				"index":         blockIdx,
				"content_block": object{"type": "tool_use", "id": callID, "name": tc.Function.Name, "input": object{}},
			})
			out = append(out, sseEvent{Event: "content_block_start", Data: startData})
		}
		if tc.Function.Arguments != "" {
			out = append(out, makeAnthropicDeltaEvent(blockIdx, "input_json_delta", tc.Function.Arguments))
		}
	}

	return out, hasContent, false, "", nil
}

func (e *anthropicBridgeEmitter) ensureStart() []sseEvent {
	if e.started {
		return nil
	}
	e.started = true
	if e.msgID == "" {
		e.msgID = "msg_prism"
	}
	data, _ := json.Marshal(object{
		"type": "message_start",
		"message": object{
			"id":            e.msgID,
			"type":          "message",
			"role":          "assistant",
			"content":       []object{},
			"model":         e.alias,
			"stop_reason":   nil,
			"stop_sequence": nil,
			"usage":         object{"input_tokens": 0, "output_tokens": 0},
		},
	})
	return []sseEvent{{Event: "message_start", Data: data}}
}

func (e *anthropicBridgeEmitter) closeOpenBlock() []sseEvent {
	if e.openBlockIdx < 0 {
		return nil
	}
	idx := e.openBlockIdx
	e.openBlockIdx = -1
	if idx == e.textBlockIdx {
		e.textBlockIdx = -1
	}
	data, _ := json.Marshal(object{"type": "content_block_stop", "index": idx})
	return []sseEvent{{Event: "content_block_stop", Data: data}}
}
