package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

// claudeChat은 Claude처럼 답한다. Prism의 변환 실수를 찾을 수 있게, 실제 Claude가 거부하는 요청은 똑같이 거부한다.
func claudeChat(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model     string `json:"model"`
		MaxTokens int    `json:"max_tokens"`
		System    any    `json:"system"`
		Messages  []struct {
			Role    string `json:"role"`
			Content any    `json:"content"`
		} `json:"messages"`
		Tools []struct {
			Type         string          `json:"type"`
			Name         string          `json:"name"`
			Description  string          `json:"description"`
			InputSchema  json.RawMessage `json:"input_schema"`
			Strict       bool            `json:"strict"`
			CacheControl any             `json:"cache_control"`
		} `json:"tools"`
		ToolChoice    any      `json:"tool_choice"`
		StopSequences []string `json:"stop_sequences"`
		OutputConfig  any      `json:"output_config"`
		Metadata          any      `json:"metadata"`
		Thinking          any      `json:"thinking"`
		ContextManagement any      `json:"context_management"`
		Container         any      `json:"container"`
		MCPServers        any      `json:"mcp_servers"`
		ServiceTier       string   `json:"service_tier"`
		Stream            bool     `json:"stream"`
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields() // temperature처럼 받지 않는 항목이 오면 거부한다
	if err := decoder.Decode(&req); err != nil {
		claudeError(w, http.StatusBadRequest, err.Error())
		return
	}
	if r.Header.Get("anthropic-version") == "" || req.MaxTokens < 1 || len(req.Messages) == 0 {
		claudeError(w, http.StatusBadRequest, "anthropic-version, max_tokens, messages가 필요합니다")
		return
	}
	turn := 0
	lastIdx := len(req.Messages) - 1
	for i, m := range req.Messages {
		if m.Role == "system" {
			continue // 최신 Claude Code가 messages 안에 넣는 system 컨텍스트 블록 허용
		}
		if want := []string{"user", "assistant"}[turn%2]; m.Role != want {
			claudeError(w, http.StatusBadRequest, fmt.Sprintf("messages.%d: 역할은 %s여야 합니다", i, want))
			return
		}
		lastIdx = i
		turn++
	}

	last := req.Messages[lastIdx].Content
	question, results := textOf(last), []string{}
	blocks, _ := last.([]any)
	for _, block := range blocks {
		if b, ok := block.(object); ok && b["type"] == "tool_result" {
			results = append(results, textOf(b["content"]))
		}
	}
	if simulate(w, req.Model, question, claudeError) {
		return
	}

	// 실제 Claude처럼 답변 앞에 내용이 빈 생각(thinking)을 붙인다
	answer, stop := answerTo(question, results), "end_turn"
	content := []object{{"type": "thinking", "thinking": "", "signature": "fake"}}
	if strings.Contains(question, "[도구]") {
		answer, stop = "", "tool_use"
		for i, tool := range req.Tools {
			content = append(content, object{"type": "tool_use", "id": fmt.Sprintf("toolu_%d", i+1), "name": tool.Name,
				"input": json.RawMessage(strings.Join(toolArguments(question), ""))})
		}
	} else {
		content = append(content, object{"type": "text", "text": answer})
	}
	input, output := tokens(question), tokens(answer)+10*(len(content)-1)

	if !req.Stream {
		writeJSON(w, http.StatusOK, object{
			"id": "msg_fake", "type": "message", "role": "assistant", "model": req.Model,
			"content": content, "stop_reason": stop, "stop_sequence": nil,
			"usage": object{"input_tokens": input, "output_tokens": output},
		})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	send := func(name string, body object) {
		body["type"] = name
		writeEvent(w, name, body)
	}
	send("message_start", object{"message": object{
		"id": "msg_fake", "type": "message", "role": "assistant", "model": req.Model, "content": []object{},
		"stop_reason": nil, "usage": object{"input_tokens": input, "output_tokens": 1},
	}})
	send("ping", object{})
	for i, block := range content {
		delta := func(d object) { send("content_block_delta", object{"index": i, "delta": d}) }
		switch block["type"] {
		case "thinking":
			send("content_block_start", object{"index": i, "content_block": object{"type": "thinking", "thinking": "", "signature": ""}})
			delta(object{"type": "signature_delta", "signature": "fake"})
		case "text":
			send("content_block_start", object{"index": i, "content_block": object{"type": "text", "text": ""}})
			streamWords(r, question, answer, func(word string) { delta(object{"type": "text_delta", "text": word}) })
		case "tool_use":
			block["input"] = object{}
			send("content_block_start", object{"index": i, "content_block": block})
			for _, part := range toolArguments(question) {
				delta(object{"type": "input_json_delta", "partial_json": part})
			}
		}
		send("content_block_stop", object{"index": i})
	}
	send("message_delta", object{"delta": object{"stop_reason": stop, "stop_sequence": nil}, "usage": object{"output_tokens": output}})
	send("message_stop", object{})
}

func claudeError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, object{"type": "error", "error": object{"type": "fake_error", "message": message}})
}

func claudeCountTokens(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Model    string `json:"model"`
		System   any    `json:"system"`
		Messages []struct {
			Content any `json:"content"`
		} `json:"messages"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || len(req.Messages) == 0 {
		claudeError(w, http.StatusBadRequest, "messages가 필요합니다")
		return
	}
	total := tokens(textOf(req.System))
	for _, m := range req.Messages {
		total += tokens(textOf(m.Content))
	}
	writeJSON(w, http.StatusOK, object{"input_tokens": total})
}
