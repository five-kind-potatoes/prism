package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// claudeUsage는 Claude가 알려준 토큰 사용량이다. InputTokens에는 캐시를 쓴 토큰이 빠져 있다.
type claudeUsage struct {
	InputTokens         int `json:"input_tokens"`
	CacheReadTokens     int `json:"cache_read_input_tokens"`
	CacheCreationTokens int `json:"cache_creation_input_tokens"`
	OutputTokens        int `json:"output_tokens"`
}

// unified는 캐시 토큰을 입력에 더해 OpenAI와 같은 기준으로 맞춘다.
func (c claudeUsage) unified() usage {
	var u usage
	u.PromptTokens = c.InputTokens + c.CacheReadTokens + c.CacheCreationTokens
	u.CompletionTokens = c.OutputTokens
	u.TotalTokens = u.PromptTokens + u.CompletionTokens
	u.PromptTokensDetails.CachedTokens = c.CacheReadTokens
	u.PromptTokensDetails.CacheWriteTokens = c.CacheCreationTokens
	return u
}

// finishReason은 답변이 끝난 이유를 OpenAI의 이름으로 바꾼다.
// 모르는 이유를 stop으로 바꾸면 덜 끝난 답변을 정상으로 오해하므로 오류로 처리한다.
func finishReason(stopReason string) (string, error) {
	switch stopReason {
	case "end_turn", "stop_sequence":
		return "stop", nil
	case "max_tokens", "model_context_window_exceeded":
		return "length", nil
	case "tool_use":
		return "tool_calls", nil
	case "refusal":
		return "content_filter", nil // 안전상의 이유로 답변을 거부함
	}
	return "", fmt.Errorf("알 수 없는 stop_reason: %q", stopReason)
}

type claudeBlock struct {
	Type  string          `json:"type"`
	Text  string          `json:"text"`
	ID    string          `json:"id"`
	Name  string          `json:"name"`
	Input json.RawMessage `json:"input"`
}

func (b claudeBlock) arguments() string {
	if isNull(b.Input) {
		return "{}"
	}
	return string(b.Input)
}

// answerFromClaude는 완성된 Claude 답변을 OpenAI 형식으로 바꾼다.
// 답변을 바꾸지 못해도 사용량을 알면 함께 돌려준다. 비용은 이미 들었기 때문이다.
func answerFromClaude(body []byte) ([]byte, *usage, error) {
	var in struct {
		ID         string        `json:"id"`
		Model      string        `json:"model"`
		Content    []claudeBlock `json:"content"`
		StopReason string        `json:"stop_reason"`
		Usage      *claudeUsage  `json:"usage"`
	}
	if err := json.Unmarshal(body, &in); err != nil {
		return nil, nil, err
	}
	var used *usage
	if in.Usage != nil {
		u := in.Usage.unified()
		used = &u
	}
	reason, err := finishReason(in.StopReason)
	if err != nil {
		return nil, used, err
	}

	// 답변 앞에 생각(thinking)이 올 수 있으므로 순서가 아니라 종류로 찾는다
	text := ""
	var calls []object
	for _, block := range in.Content {
		switch block.Type {
		case "text":
			text += block.Text
		case "tool_use":
			calls = append(calls, object{"id": block.ID, "type": "function", "function": object{"name": block.Name, "arguments": block.arguments()}})
		}
	}
	message := object{"role": "assistant", "content": text, "refusal": nil}
	if len(calls) > 0 {
		message["tool_calls"] = calls
		if text == "" {
			message["content"] = nil
		}
	}
	out, err := json.Marshal(object{
		"id": in.ID, "object": "chat.completion", "created": time.Now().Unix(), "model": in.Model,
		"choices": []object{{"index": 0, "message": message, "logprobs": nil, "finish_reason": reason}},
		"usage":   used,
	})
	return out, used, err
}

// claudeStream은 Claude의 답변 조각을 OpenAI 조각으로 바꾼다. 요청마다 하나씩 만든다.
type claudeStream struct {
	id, model string
	created   int64
	usage     claudeUsage
	calls     int         // 지금까지 시작한 도구 호출 수
	tool      claudeBlock // 지금 받고 있는 도구 호출
	sentArgs  bool        // 지금 받고 있는 도구의 인자를 한 조각이라도 보냈는지
	finished  bool        // 끝난 이유를 받았는지
}

// translate는 Claude 조각 하나를 OpenAI 조각 0개 이상으로 바꾼다.
func (s *claudeStream) translate(data []byte) ([][]byte, error) {
	var event struct {
		Type    string `json:"type"`
		Message struct {
			ID    string      `json:"id"`
			Model string      `json:"model"`
			Usage claudeUsage `json:"usage"`
		} `json:"message"`
		ContentBlock claudeBlock `json:"content_block"`
		Delta        struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			PartialJSON string `json:"partial_json"`
			StopReason  string `json:"stop_reason"`
		} `json:"delta"`
		Usage json.RawMessage `json:"usage"`
	}
	if err := json.Unmarshal(data, &event); err != nil {
		return nil, err
	}

	switch event.Type {
	case "message_start":
		s.id, s.model, s.usage, s.created = event.Message.ID, event.Message.Model, event.Message.Usage, time.Now().Unix()
		return s.delta(object{"role": "assistant", "content": ""}, nil), nil

	case "content_block_start":
		s.tool, s.sentArgs = event.ContentBlock, false
		if s.tool.Type == "tool_use" {
			s.calls++
			return s.delta(object{"tool_calls": []object{{
				"index": s.calls - 1, "id": s.tool.ID, "type": "function", "function": object{"name": s.tool.Name, "arguments": ""},
			}}}, nil), nil
		}

	case "content_block_delta":
		if event.Delta.Type == "text_delta" && event.Delta.Text != "" {
			return s.delta(object{"content": event.Delta.Text}, nil), nil
		}
		if event.Delta.Type == "input_json_delta" && event.Delta.PartialJSON != "" {
			s.sentArgs = true
			return s.arguments(event.Delta.PartialJSON), nil
		}

	case "content_block_stop":
		if s.tool.Type == "tool_use" && !s.sentArgs {
			return s.arguments(s.tool.arguments()), nil // 인자가 없는 도구도 "{}"를 받아야 한다
		}

	case "message_delta":
		// 사용량은 누적값이다. 새로 온 항목만 덮어쓴다
		if !isNull(event.Usage) {
			if err := json.Unmarshal(event.Usage, &s.usage); err != nil {
				return nil, err
			}
		}
		if event.Delta.StopReason != "" {
			reason, err := finishReason(event.Delta.StopReason)
			if err != nil {
				return nil, err
			}
			s.finished = true
			return s.delta(object{}, reason), nil
		}

	case "message_stop":
		if !s.finished {
			return nil, errors.New("끝난 이유 없이 답변이 끝났다")
		}
		return [][]byte{s.chunk([]object{}, s.usage.unified()), []byte("[DONE]")}, nil

	case "error":
		return [][]byte{data}, nil // 오류의 모양은 relayStream이 통일한다
	}
	return nil, nil // ping, 생각 등 서비스에 보내지 않는 조각
}

func (s *claudeStream) arguments(part string) [][]byte {
	return s.delta(object{"tool_calls": []object{{"index": s.calls - 1, "function": object{"arguments": part}}}}, nil)
}

func (s *claudeStream) delta(delta object, finish any) [][]byte {
	return [][]byte{s.chunk([]object{{"index": 0, "delta": delta, "logprobs": nil, "finish_reason": finish}}, nil)}
}

func (s *claudeStream) chunk(choices []object, used any) []byte {
	data, _ := json.Marshal(object{
		"id": s.id, "object": "chat.completion.chunk", "created": s.created, "model": s.model, "choices": choices, "usage": used,
	})
	return data
}
