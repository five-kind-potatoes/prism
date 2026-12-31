package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// openAIResponses는 OpenAI Responses API(POST /v1/responses)를 흉내 낸다.
// Codex CLI 연동 및 스트리밍·도구 호출·개인정보 마스킹·사용량 기록 검증에 사용한다.
func openAIResponses(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model        string `json:"model"`
		Instructions string `json:"instructions"`
		Input        any    `json:"input"`
		Tools        []struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"tools"`
		Stream bool `json:"stream"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || req.Input == nil {
		openAIError(w, http.StatusBadRequest, "요청 형식이 올바르지 않습니다")
		return
	}

	question, results := extractResponsesInput(req.Input)
	if simulate(w, req.Model, question, openAIError) {
		return
	}

	answer := answerTo(question, results)
	var toolCalls []object
	if strings.Contains(question, "[도구]") && len(results) == 0 {
		for i, tool := range req.Tools {
			name := tool.Name
			if name == "" {
				name = tool.Type
			}
			toolCalls = append(toolCalls, object{
				"id":        fmt.Sprintf("fc_%d", i+1),
				"type":      "function_call",
				"status":    "completed",
				"call_id":   fmt.Sprintf("call_%d", i+1),
				"name":      name,
				"arguments": strings.Join(toolArguments(question), ""),
			})
		}
		answer = ""
	}

	inputTokens := tokens(question) + tokens(req.Instructions)
	outputTokens := tokens(answer) + 10*len(toolCalls)
	usage := object{
		"input_tokens":         inputTokens,
		"input_tokens_details": object{"cached_tokens": 0},
		"output_tokens":        outputTokens,
		"output_tokens_details": object{"reasoning_tokens": 0},
		"total_tokens":         inputTokens + outputTokens,
	}

	output := []object{}
	if len(toolCalls) > 0 {
		output = toolCalls
	} else {
		output = append(output, object{
			"id":     "msg_fake_resp",
			"type":   "message",
			"status": "completed",
			"role":   "assistant",
			"content": []object{{
				"type":        "output_text",
				"text":        answer,
				"annotations": []object{},
			}},
		})
	}

	completedResponse := object{
		"id":     "resp_fake",
		"object": "response",
		"status": "completed",
		"model":  req.Model,
		"output": output,
		"usage":  usage,
	}

	if !req.Stream {
		writeJSON(w, http.StatusOK, completedResponse)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	send := func(name string, body object) {
		body["type"] = name
		writeEvent(w, name, body)
	}
	send("response.created", object{
		"response": object{
			"id": "resp_fake", "object": "response", "status": "in_progress", "model": req.Model, "output": []object{},
		},
	})
	send("response.in_progress", object{
		"response": object{
			"id": "resp_fake", "object": "response", "status": "in_progress", "model": req.Model, "output": []object{},
		},
	})

	if len(toolCalls) > 0 {
		for i, call := range toolCalls {
			itemID := call["id"].(string)
			added := object{
				"id": itemID, "type": "function_call", "status": "in_progress",
				"call_id": call["call_id"], "name": call["name"], "arguments": "",
			}
			send("response.output_item.added", object{"output_index": i, "item": added})
			for _, part := range toolArguments(question) {
				send("response.function_call_arguments.delta", object{"item_id": itemID, "output_index": i, "delta": part})
			}
			send("response.function_call_arguments.done", object{"item_id": itemID, "output_index": i, "arguments": call["arguments"]})
			send("response.output_item.done", object{"output_index": i, "item": call})
		}
	} else {
		itemID := "msg_fake_resp"
		send("response.output_item.added", object{
			"output_index": 0,
			"item":         object{"id": itemID, "type": "message", "status": "in_progress", "role": "assistant", "content": []object{}},
		})
		send("response.content_part.added", object{
			"item_id": itemID, "output_index": 0, "content_index": 0,
			"part": object{"type": "output_text", "text": "", "annotations": []object{}},
		})
		streamWords(r, question, answer, func(word string) {
			send("response.output_text.delta", object{
				"item_id": itemID, "output_index": 0, "content_index": 0, "delta": word,
			})
		})
		send("response.output_text.done", object{
			"item_id": itemID, "output_index": 0, "content_index": 0, "text": answer,
		})
		send("response.content_part.done", object{
			"item_id": itemID, "output_index": 0, "content_index": 0,
			"part": object{"type": "output_text", "text": answer, "annotations": []object{}},
		})
		send("response.output_item.done", object{"output_index": 0, "item": output[0]})
	}

	send("response.completed", object{"response": completedResponse})
}

func extractResponsesInput(input any) (question string, results []string) {
	if text, ok := input.(string); ok {
		return text, nil
	}
	items, _ := input.([]any)
	for _, raw := range items {
		item, ok := raw.(object)
		if !ok {
			continue
		}
		if item["type"] == "function_call_output" {
			results = append(results, textOf(item["output"]))
			continue
		}
		if content, ok := item["content"]; ok {
			question, results = textOf(content), nil
		}
	}
	return question, results
}
