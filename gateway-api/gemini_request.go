package main

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
)

// ignoredByGemini는 빼고 보내도 답변의 뜻이 달라지지 않는 항목이다. 뺀 항목은 응답 헤더로 알린다.
var ignoredByGemini = []string{
	"user", "metadata", "store", "service_tier", "verbosity",
	"prompt_cache_key", "prompt_cache_retention", "safety_identifier",
	"reasoning_effort", "parallel_tool_calls",
}

// geminiBody는 OpenAI 형식의 요청을 Gemini REST API(generateContent) 형식으로 바꾼다.
// ignored는 빼고 보낸 항목이다.
func (req chatRequest) geminiBody(m model) (body []byte, ignored []string, err error) {
	out := object{}
	genConfig := object{"maxOutputTokens": req.MaxTokens}
	var choice json.RawMessage

	for name, raw := range req.fields {
		if isNull(raw) {
			continue // null은 보내지 않은 것과 같다
		}
		switch name {
		case "model", "prism", "stream", "stream_options", "max_completion_tokens", "max_tokens":
		case "messages":
			system, contents, dropped, err := geminiMessages(raw)
			if err != nil {
				return nil, nil, err
			}
			if system != "" {
				out["systemInstruction"] = object{"parts": []object{{"text": system}}}
			}
			if len(contents) == 0 {
				return nil, nil, unsupported("messages에 대화 내용이 하나 이상 필요합니다")
			}
			out["contents"] = contents
			ignored = append(ignored, dropped...)
		case "temperature":
			var v float64
			if json.Unmarshal(raw, &v) != nil {
				return nil, nil, unsupported("temperature는 숫자여야 합니다")
			}
			genConfig["temperature"] = v
		case "top_p":
			var v float64
			if json.Unmarshal(raw, &v) != nil {
				return nil, nil, unsupported("top_p는 숫자여야 합니다")
			}
			genConfig["topP"] = v
		case "presence_penalty":
			var v float64
			if json.Unmarshal(raw, &v) != nil {
				return nil, nil, unsupported("presence_penalty는 숫자여야 합니다")
			}
			genConfig["presencePenalty"] = v
		case "frequency_penalty":
			var v float64
			if json.Unmarshal(raw, &v) != nil {
				return nil, nil, unsupported("frequency_penalty는 숫자여야 합니다")
			}
			genConfig["frequencyPenalty"] = v
		case "seed":
			var v int64
			if json.Unmarshal(raw, &v) != nil {
				return nil, nil, unsupported("seed는 정수여야 합니다")
			}
			genConfig["seed"] = v
		case "stop":
			var one string
			var many []string
			if json.Unmarshal(raw, &one) == nil {
				genConfig["stopSequences"] = []string{one}
			} else if json.Unmarshal(raw, &many) == nil {
				genConfig["stopSequences"] = many
			} else {
				return nil, nil, unsupported("stop은 문자열 또는 문자열 목록이어야 합니다")
			}
		case "tools":
			decls, err := geminiTools(raw)
			if err != nil {
				return nil, nil, err
			}
			if len(decls) > 0 {
				out["tools"] = []object{{"functionDeclarations": decls}}
			}
		case "tool_choice":
			choice = raw
		case "n":
			if string(raw) != "1" {
				return nil, nil, unsupported("이 모델은 답변을 하나만 만들 수 있습니다. n을 빼거나 1로 보내세요")
			}
		case "logprobs":
			if string(raw) != "false" {
				return nil, nil, unsupported("이 모델은 logprobs를 지원하지 않습니다")
			}
		case "response_format":
			if err := applyGeminiResponseFormat(raw, genConfig); err != nil {
				return nil, nil, err
			}
		default:
			if !slices.Contains(ignoredByGemini, name) {
				return nil, nil, unsupported("이 모델에는 %q 항목을 쓸 수 없습니다", name)
			}
			ignored = append(ignored, name)
		}
	}

	out["generationConfig"] = genConfig
	if out["tools"] != nil && !isNull(choice) {
		tc, err := geminiToolChoice(choice)
		if err != nil {
			return nil, nil, err
		}
		if tc != nil {
			out["toolConfig"] = tc
		}
	}

	slices.Sort(ignored)
	body, err = json.Marshal(out)
	return body, slices.Compact(ignored), err
}

func applyGeminiResponseFormat(raw json.RawMessage, genConfig object) error {
	var format struct {
		Type       string `json:"type"`
		JSONSchema struct {
			Schema json.RawMessage `json:"schema"`
		} `json:"json_schema"`
	}
	if json.Unmarshal(raw, &format) != nil {
		return unsupported("response_format 형식이 올바르지 않습니다")
	}
	switch format.Type {
	case "text":
		return nil
	case "json_object":
		genConfig["responseMimeType"] = "application/json"
		return nil
	case "json_schema":
		if isNull(format.JSONSchema.Schema) {
			return unsupported("response_format의 json_schema.schema가 필요합니다")
		}
		genConfig["responseMimeType"] = "application/json"
		genConfig["responseJsonSchema"] = format.JSONSchema.Schema
		return nil
	default:
		return unsupported("이 모델에는 %q response_format을 쓸 수 없습니다", format.Type)
	}
}

type geminiContent struct {
	Role  string   `json:"role"`
	Parts []object `json:"parts"`
}

// geminiMessages는 OpenAI 대화 목록을 Gemini의 systemInstruction과 contents로 바꾼다.
func geminiMessages(raw json.RawMessage) (system string, contents []geminiContent, ignored []string, err error) {
	var input []openAIMessage
	if json.Unmarshal(raw, &input) != nil {
		return "", nil, nil, unsupported("messages 형식이 올바르지 않습니다")
	}
	contents = []geminiContent{}
	// 같은 역할이 이어지면 한 메시지로 합친다. 여러 도구 결과는 한 user 메시지에 담아야 한다
	add := func(role string, parts ...object) {
		if last := len(contents) - 1; last >= 0 && contents[last].Role == role {
			contents[last].Parts = append(contents[last].Parts, parts...)
		} else {
			contents = append(contents, geminiContent{Role: role, Parts: parts})
		}
	}

	toolNames := map[string]string{} // tool_call_id → 함수 이름
	var instructions []string
	for i, msg := range input {
		if !isNull(msg.Audio) || !isNull(msg.FunctionCall) {
			return "", nil, nil, unsupported("messages[%d]: 이 모델에는 audio와 function_call을 쓸 수 없습니다", i)
		}
		if msg.Name != "" && msg.Role != "tool" {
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
			add("user", geminiTextParts(texts)...)
		case "assistant":
			parts := geminiTextParts(texts)
			for _, call := range msg.ToolCalls {
				if call.Type != "" && call.Type != "function" {
					return "", nil, nil, unsupported("messages[%d]: 이 모델에는 %q 종류의 도구 호출을 쓸 수 없습니다", i, call.Type)
				}
				arguments := strings.TrimSpace(call.Function.Arguments)
				if arguments == "" {
					arguments = "{}"
				}
				if !json.Valid([]byte(arguments)) || arguments[0] != '{' {
					return "", nil, nil, unsupported("messages[%d]: 도구 호출의 arguments가 JSON 객체가 아닙니다", i)
				}
				if call.ID != "" {
					toolNames[call.ID] = call.Function.Name
				}
				parts = append(parts, object{
					"functionCall": object{
						"name": call.Function.Name,
						"args": json.RawMessage(arguments),
					},
				})
			}
			if len(parts) > 0 {
				add("model", parts...)
			}
		case "tool":
			fnName := msg.Name
			if fnName == "" {
				fnName = toolNames[msg.ToolCallID]
			}
			if fnName == "" {
				return "", nil, nil, unsupported("messages[%d]: 도구 실행 결과에 해당하는 도구 이름을 찾을 수 없습니다", i)
			}
			joined := strings.TrimSpace(strings.Join(texts, "\n"))
			var respObj any = object{"output": joined}
			if len(joined) > 0 && joined[0] == '{' && json.Valid([]byte(joined)) {
				respObj = json.RawMessage(joined)
			}
			add("user", object{
				"functionResponse": object{
					"name":     fnName,
					"response": respObj,
				},
			})
		default:
			return "", nil, nil, unsupported("messages[%d]: 이 모델에는 %q 역할을 쓸 수 없습니다", i, msg.Role)
		}
	}
	return strings.Join(instructions, "\n\n"), contents, ignored, nil
}

func geminiTextParts(texts []string) []object {
	parts := make([]object, 0, len(texts))
	for _, text := range texts {
		parts = append(parts, object{"text": text})
	}
	return parts
}

func geminiTools(raw json.RawMessage) ([]object, error) {
	var tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	if json.Unmarshal(raw, &tools) != nil {
		return nil, unsupported("tools 형식이 올바르지 않습니다")
	}
	var decls []object
	for i, tool := range tools {
		if tool.Type != "function" {
			return nil, unsupported("tools[%d]: 이 모델에는 function 종류의 도구만 쓸 수 있습니다", i)
		}
		f := tool.Function
		decl := object{"name": f.Name}
		if f.Description != "" {
			decl["description"] = f.Description
		}
		// 표준 JSON Schema(additionalProperties, anyOf 등)를 그대로 받는 parametersJsonSchema를 쓴다
		if p := bytes.TrimSpace(f.Parameters); isNull(p) || string(p) == "{}" {
			decl["parametersJsonSchema"] = object{"type": "object", "properties": object{}}
		} else {
			decl["parametersJsonSchema"] = f.Parameters
		}
		decls = append(decls, decl)
	}
	return decls, nil
}

func geminiToolChoice(raw json.RawMessage) (object, error) {
	var word string
	var named struct {
		Type     string `json:"type"`
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	switch {
	case json.Unmarshal(raw, &word) == nil && word == "auto":
		return object{"functionCallingConfig": object{"mode": "AUTO"}}, nil
	case word == "none":
		return object{"functionCallingConfig": object{"mode": "NONE"}}, nil
	case word == "required":
		return object{"functionCallingConfig": object{"mode": "ANY"}}, nil
	case json.Unmarshal(raw, &named) == nil && named.Type == "function" && named.Function.Name != "":
		return object{"functionCallingConfig": object{"mode": "ANY", "allowedFunctionNames": []string{named.Function.Name}}}, nil
	default:
		return nil, unsupported("이 모델에는 이 tool_choice를 쓸 수 없습니다")
	}
}
