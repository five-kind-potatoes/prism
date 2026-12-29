package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

func openAIChat(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model    string `json:"model"`
		Messages []struct {
			Role    string `json:"role"`
			Content any    `json:"content"`
		} `json:"messages"`
		Tools []struct {
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		} `json:"tools"`
		Stream        bool `json:"stream"`
		StreamOptions struct {
			IncludeUsage bool `json:"include_usage"`
		} `json:"stream_options"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) == 0 {
		openAIError(w, http.StatusBadRequest, "요청 형식이 올바르지 않습니다")
		return
	}

	// 마지막에 이어진 tool 메시지가 도구 실행 결과다
	question, results := "", []string{}
	for _, m := range req.Messages {
		if m.Role == "tool" {
			results = append(results, textOf(m.Content))
		} else {
			question, results = textOf(m.Content), nil
		}
	}
	if simulate(w, req.Model, question, openAIError) {
		return
	}

	answer, finish := answerTo(question, results), "stop"
	var calls []object
	if strings.Contains(question, "[도구]") && len(results) == 0 {
		for i, tool := range req.Tools {
			calls = append(calls, object{"index": i, "id": fmt.Sprintf("call_%d", i+1), "type": "function",
				"function": object{"name": tool.Function.Name, "arguments": strings.Join(toolArguments(question), "")}})
		}
		answer, finish = "", "tool_calls"
	}
	input, output := tokens(question), tokens(answer)+10*len(calls)
	usage := object{"prompt_tokens": input, "completion_tokens": output, "total_tokens": input + output}

	if !req.Stream {
		message := object{"role": "assistant", "content": answer}
		if len(calls) > 0 {
			message = object{"role": "assistant", "content": nil, "tool_calls": calls}
		}
		writeJSON(w, http.StatusOK, object{
			"id": "chatcmpl-fake", "object": "chat.completion", "created": time.Now().Unix(), "model": req.Model,
			"choices": []object{{"index": 0, "message": message, "finish_reason": finish}},
			"usage":   usage,
		})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	send := func(choices []object, usage any) {
		writeEvent(w, "", object{
			"id": "chatcmpl-fake", "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": req.Model,
			"choices": choices, "usage": usage,
		})
	}
	delta := func(delta object, finish any) {
		send([]object{{"index": 0, "delta": delta, "finish_reason": finish}}, nil)
	}
	delta(object{"role": "assistant", "content": ""}, nil)
	if len(calls) > 0 {
		for i, call := range calls {
			call["function"].(object)["arguments"] = ""
			delta(object{"tool_calls": []object{call}}, nil)
			for _, part := range toolArguments(question) {
				delta(object{"tool_calls": []object{{"index": i, "function": object{"arguments": part}}}}, nil)
			}
		}
	} else {
		streamWords(r, strings.ReplaceAll(question, "[OpenAI끊김]", "[끊김]"), answer, func(word string) { delta(object{"content": word}, nil) })
	}
	delta(object{}, finish)
	if req.StreamOptions.IncludeUsage {
		send([]object{}, usage)
	}
	fmt.Fprint(w, "data: [DONE]\n\n")
}

func openAIError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, object{"error": object{"message": message, "type": "fake_error", "param": nil, "code": nil}})
}
