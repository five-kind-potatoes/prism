package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// responsesBridge는 Codex CLI(/v1/responses) 요청을 Prism 통합 providerAdapter(vLLM·Gemini·Claude 등)로
// 변환해 호출하고, 결과를 다시 OpenAI Responses 형식(JSON/SSE)으로 돌려준다.
func responsesBridge() *nativeBridge {
	return &nativeBridge{
		toChatRequest:    responsesToChatRequest,
		fromChatAnswer:   openAIToResponsesAnswer,
		newStreamEmitter: func(alias string) chatToNativeStream { return newResponsesBridgeEmitter(alias) },
	}
}

// responsesToChatRequest는 OpenAI Responses API 요청을 통합 OpenAI Chat Completions chatRequest로 변환한다.
func responsesToChatRequest(req nativeRequest, target model) (chatRequest, error) {
	if !isNull(req.Fields["previous_response_id"]) {
		return chatRequest{}, unsupported("previous_response_id는 OpenAI 네이티브 모델에서만 사용할 수 있습니다")
	}
	fields := map[string]json.RawMessage{}
	fields["model"], _ = json.Marshal(req.Alias)
	if req.Stream {
		fields["stream"] = json.RawMessage("true")
	}
	if raw := req.Fields["max_output_tokens"]; !isNull(raw) && target.Provider != "local" {
		fields["max_completion_tokens"] = raw
	}
	for _, key := range []string{"temperature", "top_p"} {
		if raw := req.Fields[key]; !isNull(raw) {
			fields[key] = raw
		}
	}

	// text.format → response_format
	if rawText := req.Fields["text"]; !isNull(rawText) {
		var textCfg struct {
			Format struct {
				Type   string          `json:"type"`
				Name   string          `json:"name"`
				Schema json.RawMessage `json:"schema"`
				Strict bool            `json:"strict"`
			} `json:"format"`
		}
		if json.Unmarshal(rawText, &textCfg) == nil {
			switch textCfg.Format.Type {
			case "json_object":
				fields["response_format"] = json.RawMessage(`{"type":"json_object"}`)
			case "json_schema":
				if !isNull(textCfg.Format.Schema) {
					fields["response_format"], _ = json.Marshal(object{
						"type": "json_schema",
						"json_schema": object{
							"name":   textCfg.Format.Name,
							"schema": textCfg.Format.Schema,
							"strict": textCfg.Format.Strict,
						},
					})
				}
			}
		}
	}

	var outMsgs []object
	if rawInstr := req.Fields["instructions"]; !isNull(rawInstr) {
		var instr string
		if json.Unmarshal(rawInstr, &instr) == nil && strings.TrimSpace(instr) != "" {
			outMsgs = append(outMsgs, object{"role": "system", "content": instr})
		}
	}

	// 연속된 function_call 항목은 하나의 assistant 메시지(tool_calls)로 묶는다
	var pendingCalls []object
	flushCalls := func() {
		if len(pendingCalls) == 0 {
			return
		}
		if n := len(outMsgs); n > 0 && outMsgs[n-1]["role"] == "assistant" {
			existing, _ := outMsgs[n-1]["tool_calls"].([]object)
			outMsgs[n-1]["tool_calls"] = append(existing, pendingCalls...)
		} else {
			outMsgs = append(outMsgs, object{"role": "assistant", "content": nil, "tool_calls": pendingCalls})
		}
		pendingCalls = nil
	}

	rawInput := req.Fields["input"]
	var plainInput string
	if json.Unmarshal(rawInput, &plainInput) == nil {
		if strings.TrimSpace(plainInput) != "" {
			outMsgs = append(outMsgs, object{"role": "user", "content": plainInput})
		}
	} else {
		var items []struct {
			Type      string          `json:"type"`
			Role      string          `json:"role"`
			Content   json.RawMessage `json:"content"`
			CallID    string          `json:"call_id"`
			Name      string          `json:"name"`
			Arguments string          `json:"arguments"`
			Input     string          `json:"input"`
			Output    json.RawMessage `json:"output"`
		}
		if err := json.Unmarshal(rawInput, &items); err != nil {
			return chatRequest{}, unsupported("input 형식이 올바르지 않습니다")
		}
		for _, item := range items {
			switch item.Type {
			case "", "message":
				flushCalls()
				role := item.Role
				if role == "developer" {
					role = "system"
				}
				if role == "" {
					role = "user"
				}
				if txt := extractResponsesText(item.Content); strings.TrimSpace(txt) != "" {
					outMsgs = append(outMsgs, object{"role": role, "content": txt})
				}
			case "function_call":
				args := strings.TrimSpace(item.Arguments)
				if args == "" {
					args = "{}"
				}
				pendingCalls = append(pendingCalls, object{
					"id":   item.CallID,
					"type": "function",
					"function": object{
						"name":      item.Name,
						"arguments": args,
					},
				})
			case "custom_tool_call":
				args := strings.TrimSpace(item.Input)
				if len(args) == 0 || args[0] != '{' || !json.Valid([]byte(args)) {
					encoded, _ := json.Marshal(object{"input": item.Input})
					args = string(encoded)
				}
				pendingCalls = append(pendingCalls, object{
					"id":   item.CallID,
					"type": "function",
					"function": object{
						"name":      item.Name,
						"arguments": args,
					},
				})
			case "function_call_output", "custom_tool_call_output":
				flushCalls()
				outMsgs = append(outMsgs, object{
					"role":         "tool",
					"tool_call_id": item.CallID,
					"content":      extractResponsesText(item.Output),
				})
			}
		}
		flushCalls()
	}

	if len(outMsgs) == 0 {
		return chatRequest{}, unsupported("input에 변환할 대화 내용이 없습니다")
	}
	fields["messages"], _ = json.Marshal(outMsgs)

	if rawTools := req.Fields["tools"]; !isNull(rawTools) {
		if converted := convertResponsesTools(rawTools); len(converted) > 0 {
			fields["tools"], _ = json.Marshal(converted)
		}
	}

	if rawChoice := req.Fields["tool_choice"]; !isNull(rawChoice) && fields["tools"] != nil {
		var word string
		var named struct {
			Type string `json:"type"`
			Name string `json:"name"`
		}
		switch {
		case json.Unmarshal(rawChoice, &word) == nil && slices.Contains([]string{"auto", "none", "required"}, word):
			fields["tool_choice"] = rawChoice
		case json.Unmarshal(rawChoice, &named) == nil && named.Type == "function" && named.Name != "":
			fields["tool_choice"], _ = json.Marshal(object{"type": "function", "function": object{"name": named.Name}})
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

func convertResponsesTools(raw json.RawMessage) []object {
	var inTools []struct {
		Type        string          `json:"type"`
		Name        string          `json:"name"`
		Description string          `json:"description"`
		Parameters  json.RawMessage `json:"parameters"`
		Tools       json.RawMessage `json:"tools"`
	}
	if json.Unmarshal(raw, &inTools) != nil {
		return nil
	}
	var out []object
	for _, t := range inTools {
		switch t.Type {
		case "function":
			if t.Name == "" {
				continue
			}
			fn := object{"name": t.Name}
			if t.Description != "" {
				fn["description"] = t.Description
			}
			if p := bytes.TrimSpace(t.Parameters); !isNull(p) {
				fn["parameters"] = json.RawMessage(p)
			} else {
				fn["parameters"] = object{"type": "object", "properties": object{}}
			}
			out = append(out, object{"type": "function", "function": fn})
		case "custom":
			if t.Name == "" {
				continue
			}
			fn := object{
				"name": t.Name,
				"parameters": object{
					"type":       "object",
					"properties": object{"input": object{"type": "string"}},
					"required":   []string{"input"},
				},
			}
			if t.Description != "" {
				fn["description"] = t.Description
			}
			out = append(out, object{"type": "function", "function": fn})
		case "namespace":
			if !isNull(t.Tools) {
				out = append(out, convertResponsesTools(t.Tools)...)
			}
		}
	}
	return out
}

func extractResponsesText(raw json.RawMessage) string {
	if isNull(raw) {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var parts []struct {
		Type    string `json:"type"`
		Text    string `json:"text"`
		Refusal string `json:"refusal"`
	}
	if json.Unmarshal(raw, &parts) == nil {
		var out []string
		for _, p := range parts {
			switch p.Type {
			case "", "text", "input_text", "output_text":
				if p.Text != "" {
					out = append(out, p.Text)
				}
			case "refusal":
				if p.Refusal != "" {
					out = append(out, p.Refusal)
				}
			}
		}
		return strings.Join(out, "\n")
	}
	return ""
}

func responsesUsageObject(u *usage) object {
	if u == nil {
		return object{
			"input_tokens":          0,
			"input_tokens_details":  object{"cached_tokens": 0},
			"output_tokens":         0,
			"output_tokens_details": object{"reasoning_tokens": 0},
			"total_tokens":          0,
		}
	}
	return object{
		"input_tokens":          u.PromptTokens,
		"input_tokens_details":  object{"cached_tokens": u.PromptTokensDetails.CachedTokens},
		"output_tokens":         u.CompletionTokens,
		"output_tokens_details": object{"reasoning_tokens": 0},
		"total_tokens":          u.PromptTokens + u.CompletionTokens,
	}
}

// openAIToResponsesAnswer는 통합 OpenAI chat.completion 응답을 OpenAI Responses JSON으로 바꾼다.
func openAIToResponsesAnswer(alias string, openAIJSON []byte, used *usage) ([]byte, error) {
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
	respID := in.ID
	if respID == "" {
		respID = "resp_prism"
	}
	status := "completed"
	output := []object{}
	if len(in.Choices) > 0 {
		c0 := in.Choices[0]
		if c0.FinishReason == "length" {
			status = "incomplete"
		}
		if c0.Message.Content != "" || len(c0.Message.ToolCalls) == 0 {
			output = append(output, object{
				"id":     "msg_" + respID,
				"type":   "message",
				"status": "completed",
				"role":   "assistant",
				"content": []object{{
					"type":        "output_text",
					"text":        c0.Message.Content,
					"annotations": []object{},
				}},
			})
		}
		for i, tc := range c0.Message.ToolCalls {
			callID := tc.ID
			if callID == "" {
				callID = fmt.Sprintf("call_prism_%d", i+1)
			}
			args := tc.Function.Arguments
			if args == "" {
				args = "{}"
			}
			output = append(output, object{
				"id":        fmt.Sprintf("fc_%s_%d", respID, i+1),
				"type":      "function_call",
				"status":    "completed",
				"call_id":   callID,
				"name":      tc.Function.Name,
				"arguments": args,
			})
		}
	}
	return json.Marshal(object{
		"id":     respID,
		"object": "response",
		"status": status,
		"model":  alias,
		"output": output,
		"usage":  responsesUsageObject(used),
	})
}

type bridgedToolState struct {
	itemID      string
	outputIndex int
	callID      string
	name        string
	args        strings.Builder
}

// responsesBridgeEmitter는 통합 OpenAI 스트림 조각을 OpenAI Responses SSE 이벤트 시퀀스로 변환한다.
type responsesBridgeEmitter struct {
	alias           string
	respID          string
	started         bool
	nextOutputIndex int
	msgItemID       string
	msgOutputIndex  int
	textBuf         strings.Builder
	tools           map[int]*bridgedToolState
	toolOrder       []int
	finishReason    string
	used            *usage
}

func newResponsesBridgeEmitter(alias string) *responsesBridgeEmitter {
	return &responsesBridgeEmitter{
		alias:          alias,
		msgOutputIndex: -1,
		tools:          map[int]*bridgedToolState{},
	}
}

func (e *responsesBridgeEmitter) usage() *usage { return e.used }

func (e *responsesBridgeEmitter) emit(piece []byte) (out []sseEvent, hasContent bool, done bool, errMsg string, err error) {
	if string(piece) == "[DONE]" {
		out = append(out, e.ensureStart()...)
		completedOutput := []object{}

		if e.msgOutputIndex >= 0 {
			fullText := e.textBuf.String()
			msgItem := object{
				"id":     e.msgItemID,
				"type":   "message",
				"status": "completed",
				"role":   "assistant",
				"content": []object{{
					"type":        "output_text",
					"text":        fullText,
					"annotations": []object{},
				}},
			}
			out = append(out,
				makeResponsesEvent("response.output_text.done", object{
					"item_id": e.msgItemID, "output_index": e.msgOutputIndex, "content_index": 0, "text": fullText,
				}),
				makeResponsesEvent("response.content_part.done", object{
					"item_id": e.msgItemID, "output_index": e.msgOutputIndex, "content_index": 0,
					"part": object{"type": "output_text", "text": fullText, "annotations": []object{}},
				}),
				makeResponsesEvent("response.output_item.done", object{
					"output_index": e.msgOutputIndex, "item": msgItem,
				}),
			)
			completedOutput = append(completedOutput, msgItem)
		}

		for _, idx := range e.toolOrder {
			st := e.tools[idx]
			args := st.args.String()
			if args == "" {
				args = "{}"
			}
			fcItem := object{
				"id":        st.itemID,
				"type":      "function_call",
				"status":    "completed",
				"call_id":   st.callID,
				"name":      st.name,
				"arguments": args,
			}
			out = append(out,
				makeResponsesEvent("response.function_call_arguments.done", object{
					"item_id": st.itemID, "output_index": st.outputIndex, "arguments": args,
				}),
				makeResponsesEvent("response.output_item.done", object{
					"output_index": st.outputIndex, "item": fcItem,
				}),
			)
			completedOutput = append(completedOutput, fcItem)
		}

		status := "completed"
		evType := "response.completed"
		if e.finishReason == "length" {
			status = "incomplete"
			evType = "response.incomplete"
		}
		out = append(out, makeResponsesEvent(evType, object{
			"response": object{
				"id":     e.respID,
				"object": "response",
				"status": status,
				"model":  e.alias,
				"output": completedOutput,
				"usage":  responsesUsageObject(e.used),
			},
		}))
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
	if part.ID != "" && e.respID == "" {
		e.respID = part.ID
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
		if e.msgOutputIndex < 0 {
			e.msgOutputIndex = e.nextOutputIndex
			e.nextOutputIndex++
			e.msgItemID = "msg_" + e.respID
			out = append(out,
				makeResponsesEvent("response.output_item.added", object{
					"output_index": e.msgOutputIndex,
					"item":         object{"id": e.msgItemID, "type": "message", "status": "in_progress", "role": "assistant", "content": []object{}},
				}),
				makeResponsesEvent("response.content_part.added", object{
					"item_id": e.msgItemID, "output_index": e.msgOutputIndex, "content_index": 0,
					"part": object{"type": "output_text", "text": "", "annotations": []object{}},
				}),
			)
		}
		e.textBuf.WriteString(c0.Delta.Content)
		out = append(out, makeResponsesEvent("response.output_text.delta", object{
			"item_id": e.msgItemID, "output_index": e.msgOutputIndex, "content_index": 0, "delta": c0.Delta.Content,
		}))
	}

	for _, tc := range c0.Delta.ToolCalls {
		hasContent = true
		out = append(out, e.ensureStart()...)
		st, exists := e.tools[tc.Index]
		if !exists {
			idx := e.nextOutputIndex
			e.nextOutputIndex++
			callID := tc.ID
			if callID == "" {
				callID = fmt.Sprintf("call_prism_%d", idx+1)
			}
			st = &bridgedToolState{
				itemID:      fmt.Sprintf("fc_%s_%d", e.respID, idx+1),
				outputIndex: idx,
				callID:      callID,
				name:        tc.Function.Name,
			}
			e.tools[tc.Index] = st
			e.toolOrder = append(e.toolOrder, tc.Index)
			out = append(out, makeResponsesEvent("response.output_item.added", object{
				"output_index": st.outputIndex,
				"item": object{
					"id": st.itemID, "type": "function_call", "status": "in_progress",
					"call_id": st.callID, "name": st.name, "arguments": "",
				},
			}))
		}
		if tc.Function.Arguments != "" {
			st.args.WriteString(tc.Function.Arguments)
			out = append(out, makeResponsesEvent("response.function_call_arguments.delta", object{
				"item_id": st.itemID, "output_index": st.outputIndex, "delta": tc.Function.Arguments,
			}))
		}
	}

	return out, hasContent, false, "", nil
}

func (e *responsesBridgeEmitter) ensureStart() []sseEvent {
	if e.started {
		return nil
	}
	e.started = true
	if e.respID == "" {
		e.respID = "resp_prism"
	}
	base := object{"id": e.respID, "object": "response", "status": "in_progress", "model": e.alias, "output": []object{}}
	return []sseEvent{
		makeResponsesEvent("response.created", object{"response": base}),
		makeResponsesEvent("response.in_progress", object{"response": base}),
	}
}

func makeResponsesEvent(name string, body object) sseEvent {
	body["type"] = name
	data, _ := json.Marshal(body)
	return sseEvent{Event: name, Data: data}
}
