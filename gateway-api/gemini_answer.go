package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// geminiUsage는 Gemini가 알려준 토큰 사용량이다.
// promptTokenCount에는 cachedContentTokenCount가 이미 포함돼 있고,
// thoughtsTokenCount는 출력 요금 기준으로 과금되므로 CompletionTokens에 합산한다.
type geminiUsage struct {
	PromptTokenCount        int `json:"promptTokenCount"`
	CachedContentTokenCount int `json:"cachedContentTokenCount"`
	CandidatesTokenCount    int `json:"candidatesTokenCount"`
	ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
	TotalTokenCount         int `json:"totalTokenCount"`
}

func (g geminiUsage) unified() usage {
	var u usage
	u.PromptTokens = g.PromptTokenCount
	u.CompletionTokens = g.CandidatesTokenCount + g.ThoughtsTokenCount
	u.TotalTokens = u.PromptTokens + u.CompletionTokens
	u.PromptTokensDetails.CachedTokens = g.CachedContentTokenCount
	return u
}

// geminiFinishReason은 Gemini의 종료 이유를 OpenAI 이름으로 바꾼다.
// Gemini는 도구 호출을 반환할 때도 finishReason이 STOP이므로 hasTools를 함께 확인한다.
func geminiFinishReason(reason string, hasTools bool) (string, error) {
	switch reason {
	case "STOP":
		if hasTools {
			return "tool_calls", nil
		}
		return "stop", nil
	case "MAX_TOKENS":
		return "length", nil
	case "SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "LANGUAGE":
		return "content_filter", nil
	}
	return "", fmt.Errorf("알 수 없는 finishReason: %q", reason)
}

type geminiFunctionCall struct {
	ID   string          `json:"id"`
	Name string          `json:"name"`
	Args json.RawMessage `json:"args"`
}

func (fc geminiFunctionCall) arguments() string {
	if isNull(fc.Args) {
		return "{}"
	}
	return string(fc.Args)
}

type geminiPart struct {
	Text         string              `json:"text"`
	Thought      bool                `json:"thought"`
	FunctionCall *geminiFunctionCall `json:"functionCall"`
}

type geminiCandidate struct {
	Content struct {
		Role  string       `json:"role"`
		Parts []geminiPart `json:"parts"`
	} `json:"content"`
	FinishReason string `json:"finishReason"`
}

type geminiResponse struct {
	ResponseID     string            `json:"responseId"`
	ModelVersion   string            `json:"modelVersion"`
	Candidates     []geminiCandidate `json:"candidates"`
	PromptFeedback *struct {
		BlockReason string `json:"blockReason"`
	} `json:"promptFeedback"`
	UsageMetadata *geminiUsage    `json:"usageMetadata"`
	Error         json.RawMessage `json:"error"`
}

// answerFromGemini는 완성된 Gemini 답변을 OpenAI 형식으로 바꾼다.
// 답변을 바꾸지 못해도 사용량을 알면 함께 돌려준다. 비용은 이미 들었기 때문이다.
func answerFromGemini(body []byte) ([]byte, *usage, error) {
	var in geminiResponse
	if err := json.Unmarshal(body, &in); err != nil {
		return nil, nil, err
	}
	var used *usage
	if in.UsageMetadata != nil {
		u := in.UsageMetadata.unified()
		used = &u
	}
	id := in.ResponseID
	if id == "" {
		id = "gemini"
	}

	if len(in.Candidates) == 0 {
		if in.PromptFeedback != nil && in.PromptFeedback.BlockReason != "" {
			out, err := json.Marshal(object{
				"id": id, "object": "chat.completion", "created": time.Now().Unix(), "model": in.ModelVersion,
				"choices": []object{{"index": 0, "message": object{"role": "assistant", "content": "", "refusal": nil}, "logprobs": nil, "finish_reason": "content_filter"}},
				"usage":   used,
			})
			return out, used, err
		}
		return nil, used, errors.New("Gemini 응답에 candidates가 없습니다")
	}

	cand := in.Candidates[0]
	text := ""
	var calls []object
	for _, part := range cand.Content.Parts {
		if part.Thought {
			continue // 내부 추론(thought) 텍스트는 최종 답변에서 제외한다
		}
		if part.Text != "" {
			text += part.Text
		}
		if part.FunctionCall != nil {
			callID := part.FunctionCall.ID
			if callID == "" {
				callID = fmt.Sprintf("call_gemini_%d", len(calls)+1)
			}
			calls = append(calls, object{
				"id":       callID,
				"type":     "function",
				"function": object{"name": part.FunctionCall.Name, "arguments": part.FunctionCall.arguments()},
			})
		}
	}

	reason, err := geminiFinishReason(cand.FinishReason, len(calls) > 0)
	if err != nil {
		return nil, used, err
	}

	message := object{"role": "assistant", "content": text, "refusal": nil}
	if len(calls) > 0 {
		message["tool_calls"] = calls
		if text == "" {
			message["content"] = nil
		}
	}
	out, err := json.Marshal(object{
		"id": id, "object": "chat.completion", "created": time.Now().Unix(), "model": in.ModelVersion,
		"choices": []object{{"index": 0, "message": message, "logprobs": nil, "finish_reason": reason}},
		"usage":   used,
	})
	return out, used, err
}

// geminiStream은 Gemini SSE 응답 조각을 OpenAI 조각으로 바꾼다. 요청마다 하나씩 만든다.
type geminiStream struct {
	id, model string
	created   int64
	usage     geminiUsage
	hasUsage  bool
	started   bool
	calls     int
	finished  bool
}

// translate는 Gemini SSE data 한 줄을 OpenAI 조각 0개 이상으로 바꾼다.
func (s *geminiStream) translate(data []byte) ([][]byte, error) {
	var in geminiResponse
	if err := json.Unmarshal(data, &in); err != nil {
		return nil, err
	}
	if len(in.Error) > 0 && string(in.Error) != "null" {
		return [][]byte{data}, nil // 오류의 모양은 relayStream이 통일한다
	}
	if s.created == 0 {
		s.created = time.Now().Unix()
	}
	if in.ResponseID != "" {
		s.id = in.ResponseID
	} else if s.id == "" {
		s.id = "gemini"
	}
	if in.ModelVersion != "" {
		s.model = in.ModelVersion
	}
	if in.UsageMetadata != nil {
		s.usage = *in.UsageMetadata
		s.hasUsage = true
	}

	var out [][]byte
	ensureStarted := func() {
		if !s.started {
			s.started = true
			out = append(out, s.deltaChunk(object{"role": "assistant", "content": ""}, nil))
		}
	}

	if len(in.Candidates) == 0 {
		if in.PromptFeedback != nil && in.PromptFeedback.BlockReason != "" && !s.finished {
			ensureStarted()
			out = append(out, s.deltaChunk(object{}, "content_filter"))
			if s.hasUsage {
				out = append(out, s.chunk([]object{}, s.usage.unified()))
			}
			out = append(out, []byte("[DONE]"))
			s.finished = true
		}
		return out, nil
	}

	cand := in.Candidates[0]
	for _, part := range cand.Content.Parts {
		if part.Thought {
			continue
		}
		if part.Text != "" {
			ensureStarted()
			out = append(out, s.deltaChunk(object{"content": part.Text}, nil))
		}
		if part.FunctionCall != nil {
			ensureStarted()
			s.calls++
			callID := part.FunctionCall.ID
			if callID == "" {
				callID = fmt.Sprintf("call_gemini_%d", s.calls)
			}
			out = append(out, s.deltaChunk(object{"tool_calls": []object{{
				"index":    s.calls - 1,
				"id":       callID,
				"type":     "function",
				"function": object{"name": part.FunctionCall.Name, "arguments": part.FunctionCall.arguments()},
			}}}, nil))
		}
	}

	if cand.FinishReason != "" && !s.finished {
		reason, err := geminiFinishReason(cand.FinishReason, s.calls > 0)
		if err != nil {
			return nil, err
		}
		ensureStarted()
		out = append(out, s.deltaChunk(object{}, reason))
		if s.hasUsage {
			out = append(out, s.chunk([]object{}, s.usage.unified()))
		}
		out = append(out, []byte("[DONE]"))
		s.finished = true
	}

	return out, nil
}

func (s *geminiStream) deltaChunk(delta object, finish any) []byte {
	return s.chunk([]object{{"index": 0, "delta": delta, "logprobs": nil, "finish_reason": finish}}, nil)
}

func (s *geminiStream) chunk(choices []object, used any) []byte {
	data, _ := json.Marshal(object{
		"id": s.id, "object": "chat.completion.chunk", "created": s.created, "model": s.model, "choices": choices, "usage": used,
	})
	return data
}
