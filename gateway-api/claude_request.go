package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

// defaultMaxTokens는 서비스가 답변 길이 상한을 보내지 않았을 때 쓴다. Claude는 상한이 필수다.
const defaultMaxTokens = 16_000

type object = map[string]any

// errUnsupported는 Claude 형식으로 바꿀 수 없는 요청이다. 오류 문구는 서비스에 그대로 보여준다.
type errUnsupported string

func (e errUnsupported) Error() string { return string(e) }

func unsupported(format string, args ...any) error {
	return errUnsupported(fmt.Sprintf(format, args...))
}

// ignoredByClaude는 빼고 보내도 답변의 뜻이 달라지지 않는 항목이다. 뺀 항목은 응답 헤더로 알린다.
var ignoredByClaude = []string{
	"temperature", "top_p", "presence_penalty", "frequency_penalty", "seed",
	"user", "metadata", "store", "service_tier", "verbosity",
	"prompt_cache_key", "prompt_cache_retention", "safety_identifier",
}

// claudeBody는 OpenAI 형식의 요청을 Claude 형식으로 바꾼다. ignored는 빼고 보낸 항목이다.
func (req chatRequest) claudeBody(m model) (body []byte, ignored []string, err error) {
	out := object{"model": m.Name, "max_tokens": defaultMaxTokens}
	if req.Stream {
		out["stream"] = true
	}
	var choice json.RawMessage
	parallel := true

	for name, raw := range req.fields {
		if isNull(raw) {
			continue // null은 보내지 않은 것과 같다
		}
		switch name {
		case "model", "prism", "stream", "stream_options":
		case "messages":
			system, messages, dropped, err := claudeMessages(raw)
			if err != nil {
				return nil, nil, err
			}
			if system != "" {
				out["system"] = system
			}
			out["messages"] = messages
			ignored = append(ignored, dropped...)
		case "max_completion_tokens":
			out["max_tokens"] = raw
		case "max_tokens": // 예전 이름이다. 둘 다 있으면 max_completion_tokens를 쓴다
			if isNull(req.fields["max_completion_tokens"]) {
				out["max_tokens"] = raw
			}
		case "stop":
			var one string
			if json.Unmarshal(raw, &one) == nil {
				out["stop_sequences"] = []string{one}
			} else {
				out["stop_sequences"] = raw
			}
		case "reasoning_effort":
			var effort string
			if json.Unmarshal(raw, &effort) != nil {
				return nil, nil, unsupported("reasoning_effort는 문자열이어야 합니다")
			}
			if effort == "none" || effort == "minimal" {
				effort = "low" // Claude에서 가장 낮은 단계
			}
			out["output_config"] = object{"effort": effort}
		case "tools":
			tools, err := claudeTools(raw)
			if err != nil {
				return nil, nil, err
			}
			if len(tools) > 0 {
				out["tools"] = tools
			}
		case "tool_choice":
			choice = raw
		case "parallel_tool_calls":
			if json.Unmarshal(raw, &parallel) != nil {
				return nil, nil, unsupported("parallel_tool_calls는 true 또는 false여야 합니다")
			}
		case "n":
			if string(raw) != "1" {
				return nil, nil, unsupported("이 모델은 답변을 하나만 만들 수 있습니다. n을 빼거나 1로 보내세요")
			}
		case "logprobs":
			if string(raw) != "false" {
				return nil, nil, unsupported("이 모델은 logprobs를 지원하지 않습니다")
			}
		case "response_format":
			var format struct {
				Type string `json:"type"`
			}
			if json.Unmarshal(raw, &format) != nil || format.Type != "text" {
				return nil, nil, unsupported("이 모델에는 response_format을 아직 쓸 수 없습니다")
			}
		default:
			if !slices.Contains(ignoredByClaude, name) {
				return nil, nil, unsupported("이 모델에는 %q 항목을 쓸 수 없습니다", name)
			}
			ignored = append(ignored, name)
		}
	}

	if out["tools"] != nil {
		converted, err := claudeToolChoice(choice, parallel)
		if err != nil {
			return nil, nil, err
		}
		if converted != nil {
			out["tool_choice"] = converted
		}
	}
	slices.Sort(ignored)
	body, err = json.Marshal(out)
	return body, slices.Compact(ignored), err
}

func isNull(raw json.RawMessage) bool {
	return len(raw) == 0 || string(raw) == "null"
}

// openAIMessage는 서비스가 보낸 메시지 하나다.
type openAIMessage struct {
	Role         string          `json:"role"`
	Content      json.RawMessage `json:"content"`
	Name         string          `json:"name"`
	ToolCallID   string          `json:"tool_call_id"`
	Audio        json.RawMessage `json:"audio"`
	FunctionCall json.RawMessage `json:"function_call"`
	ToolCalls    []struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Function struct {
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"function"`
	} `json:"tool_calls"`
}

type claudeMessage struct {
	Role    string   `json:"role"`
	Content []object `json:"content"`
}

// claudeMessages는 대화를 Claude 형식으로 바꾼다. 역할 지시(system)는 대화 밖으로 꺼낸다.
func claudeMessages(raw json.RawMessage) (system string, messages []claudeMessage, ignored []string, err error) {
	var input []openAIMessage
	if json.Unmarshal(raw, &input) != nil {
		return "", nil, nil, unsupported("messages 형식이 올바르지 않습니다")
	}
	messages = []claudeMessage{}
	// 같은 역할이 이어지면 한 메시지로 합친다. 도구 결과 여러 개는 반드시 한 메시지에 있어야 한다
	add := func(role string, blocks ...object) {
		if last := len(messages) - 1; last >= 0 && messages[last].Role == role {
			messages[last].Content = append(messages[last].Content, blocks...)
		} else {
			messages = append(messages, claudeMessage{role, blocks})
		}
	}

	var instructions []string
	for i, msg := range input {
		if !isNull(msg.Audio) || !isNull(msg.FunctionCall) {
			return "", nil, nil, unsupported("messages[%d]: 이 모델에는 audio와 function_call을 쓸 수 없습니다", i)
		}
		if msg.Name != "" {
			ignored = append(ignored, "messages.name")
		}
		texts, err := textParts(msg.Content)
		if err != nil {
			return "", nil, nil, unsupported("messages[%d]: %v", i, err)
		}

		switch msg.Role {
		case "system", "developer":
			instructions = append(instructions, texts...)
		case "user":
			if len(texts) == 0 {
				return "", nil, nil, unsupported("messages[%d]: 이 모델에는 빈 메시지를 보낼 수 없습니다", i)
			}
			add("user", textBlocks(texts)...)
		case "assistant":
			blocks := textBlocks(texts)
			for _, call := range msg.ToolCalls {
				if call.Type != "" && call.Type != "function" {
					return "", nil, nil, unsupported("messages[%d]: 이 모델에는 %q 종류의 도구 호출을 쓸 수 없습니다", i, call.Type)
				}
				// OpenAI는 인자를 문자열로, Claude는 JSON 객체로 적는다
				arguments := strings.TrimSpace(call.Function.Arguments)
				if arguments == "" {
					arguments = "{}"
				}
				if !json.Valid([]byte(arguments)) || arguments[0] != '{' {
					return "", nil, nil, unsupported("messages[%d]: 도구 호출의 arguments가 JSON 객체가 아닙니다", i)
				}
				blocks = append(blocks, object{"type": "tool_use", "id": call.ID, "name": call.Function.Name, "input": json.RawMessage(arguments)})
			}
			if len(blocks) > 0 {
				add("assistant", blocks...)
			}
		case "tool":
			result := object{"type": "tool_result", "tool_use_id": msg.ToolCallID}
			if len(texts) > 0 {
				result["content"] = textBlocks(texts)
			}
			add("user", result)
		default:
			return "", nil, nil, unsupported("messages[%d]: 이 모델에는 %q 역할을 쓸 수 없습니다", i, msg.Role)
		}
	}
	return strings.Join(instructions, "\n\n"), messages, ignored, nil
}

// textParts는 문자열 또는 조각 목록으로 온 내용에서 글자를 꺼낸다. Claude가 거부하는 빈 글자는 뺀다.
func textParts(raw json.RawMessage) ([]string, error) {
	if isNull(raw) {
		return nil, nil
	}
	var parts []struct{ Type, Text, Refusal string }
	var text string
	if json.Unmarshal(raw, &text) == nil {
		parts = append(parts, struct{ Type, Text, Refusal string }{Type: "text", Text: text})
	} else if json.Unmarshal(raw, &parts) != nil {
		return nil, errors.New("content 형식이 올바르지 않습니다")
	}
	var texts []string
	for _, part := range parts {
		switch part.Type {
		case "text":
		case "refusal":
			part.Text = part.Refusal
		default:
			return nil, fmt.Errorf("이 모델에는 %q 내용을 아직 보낼 수 없습니다", part.Type)
		}
		if strings.TrimSpace(part.Text) != "" {
			texts = append(texts, part.Text)
		}
	}
	return texts, nil
}

func textBlocks(texts []string) []object {
	var blocks []object
	for _, text := range texts {
		blocks = append(blocks, object{"type": "text", "text": text})
	}
	return blocks
}

func claudeTools(raw json.RawMessage) ([]object, error) {
	var tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
			Strict      bool            `json:"strict"`
		} `json:"function"`
	}
	if json.Unmarshal(raw, &tools) != nil {
		return nil, unsupported("tools 형식이 올바르지 않습니다")
	}
	var out []object
	for i, tool := range tools {
		if tool.Type != "function" {
			return nil, unsupported("tools[%d]: 이 모델에는 function 종류의 도구만 쓸 수 있습니다", i)
		}
		f := tool.Function
		converted := object{"name": f.Name, "input_schema": f.Parameters}
		if p := bytes.TrimSpace(f.Parameters); isNull(p) || string(p) == "{}" {
			converted["input_schema"] = object{"type": "object", "properties": object{}} // 인자가 없는 도구
		}
		if f.Description != "" {
			converted["description"] = f.Description
		}
		if f.Strict {
			converted["strict"] = true
		}
		out = append(out, converted)
	}
	return out, nil
}

// claudeToolChoice는 도구를 쓸지 정하는 항목을 바꾼다. 보낼 것이 없으면 nil이다.
func claudeToolChoice(raw json.RawMessage, parallel bool) (object, error) {
	choice := object{"type": "auto"}
	if !isNull(raw) {
		var word string
		var named struct {
			Type     string `json:"type"`
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		}
		switch {
		case json.Unmarshal(raw, &word) == nil && word == "auto":
		case word == "none":
			return object{"type": "none"}, nil
		case word == "required":
			choice["type"] = "any"
		case json.Unmarshal(raw, &named) == nil && named.Type == "function":
			choice["type"], choice["name"] = "tool", named.Function.Name
		default:
			return nil, unsupported("이 모델에는 이 tool_choice를 쓸 수 없습니다")
		}
	} else if parallel {
		return nil, nil
	}
	if !parallel {
		choice["disable_parallel_tool_use"] = true
	}
	return choice, nil
}
