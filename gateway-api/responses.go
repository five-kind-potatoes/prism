package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
)

// responses는 OpenAI Codex CLI가 쓰는 OpenAI Responses API(POST /v1/responses)를 처리한다.
// 요청·응답의 Responses 네이티브 형식을 그대로 살리면서 Prism의 키 인증, 별칭 치환, 보안, 예산, 기록을 적용한다.
func (g *gateway) responses(w http.ResponseWriter, r *http.Request) {
	g.passthrough(w, r, openAIResponsesSpec())
}

func isOpenAIProvider(name string) bool {
	return name == "openai" || name == "fake"
}

func openAIResponsesSpec() nativeSpec {
	return nativeSpec{
		defaultTask:      "openai-responses",
		maxTokensFields:  []string{"max_output_tokens"},
		providerMismatch: "POST /v1/responses는 OpenAI 계열 모델 별칭만 사용할 수 있습니다",
		validate:         validateOpenAIResponses,
		allowProvider:    isOpenAIProvider,
		allowFallback: func(fields map[string]json.RawMessage) bool {
			// previous_response_id는 이전 응답 상태가 저장된 모델·세션에 묶여 있어 대체 모델로 넘기지 않는다.
			return isNull(fields["previous_response_id"])
		},
		unpredictable: unpredictableResponses,
		buildRequest:  buildResponsesRequest,
		parseAnswer:   parseResponsesAnswer,
		newStreamHook: func(m *mask) nativeStreamHook { return newResponsesStreamHook(m) },
		writeErr:      writeError,
		writeStreamErr: func(w http.ResponseWriter, kind, code, message string) {
			payload, _ := json.Marshal(object{
				"type":  "error",
				"error": object{"type": kind, "code": code, "message": message},
			})
			fmt.Fprintf(w, "event: error\ndata: %s\n\n", payload)
			http.NewResponseController(w).Flush()
		},
	}
}

func validateOpenAIResponses(fields map[string]json.RawMessage) error {
	rawInput, hasInput := fields["input"]
	rawPrompt, hasPrompt := fields["prompt"]
	if (!hasInput || isNull(rawInput)) && (!hasPrompt || isNull(rawPrompt)) {
		return errors.New("input에 질문 내용을 넣어야 합니다")
	}
	if hasInput && !isNull(rawInput) {
		var text string
		if json.Unmarshal(rawInput, &text) == nil {
			if strings.TrimSpace(text) == "" {
				return errors.New("input이 비어 있습니다")
			}
			return nil
		}
		var items []json.RawMessage
		if json.Unmarshal(rawInput, &items) != nil || len(items) == 0 {
			return errors.New("input은 문자열 또는 하나 이상의 항목 배열이어야 합니다")
		}
	}
	return nil
}

func buildResponsesRequest(r *http.Request, p provider, _ model, apiKey string, body []byte) (*http.Request, error) {
	target := strings.TrimRight(p.BaseURL, "/") + "/responses"
	if r.URL != nil && r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	out, err := http.NewRequest(http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		out.Header.Set("Authorization", "Bearer "+apiKey)
	}
	if beta := r.Header.Get("OpenAI-Beta"); beta != "" {
		out.Header.Set("OpenAI-Beta", beta)
	}
	return out, nil
}

// unpredictableResponses는 예산 차단 팀에서 사전 최대 비용을 계산할 수 없는 Responses 옵션을 찾아낸다.
// Codex의 로컬 도구(function, custom, shell, apply_patch, namespace 등)는 추가 요금이 없어 허용하고,
// 토큰 외 별도 호출 요금이 붙는 OpenAI 서버사이드 툴만 차단한다.
func unpredictableResponses(fields map[string]json.RawMessage) string {
	var tier string
	if raw := fields["service_tier"]; !isNull(raw) {
		if json.Unmarshal(raw, &tier) != nil || !slices.Contains([]string{"auto", "default", "flex"}, tier) {
			return "service_tier"
		}
	}
	var tools []struct {
		Type              string `json:"type"`
		ExternalWebAccess *bool  `json:"external_web_access"`
	}
	if raw := fields["tools"]; !isNull(raw) {
		if json.Unmarshal(raw, &tools) != nil {
			return "tools"
		}
		for _, tool := range tools {
			// Codex 기본값인 캐시 전용 web_search(external_web_access: false)는 외부 검색 과금이 없어 허용한다.
			if tool.Type == "web_search" && tool.ExternalWebAccess != nil && !*tool.ExternalWebAccess {
				continue
			}
			switch {
			case strings.HasPrefix(tool.Type, "web_search"),
				strings.HasPrefix(tool.Type, "computer_use"),
				tool.Type == "file_search",
				tool.Type == "code_interpreter",
				tool.Type == "image_generation":
				return "tools의 " + tool.Type
			}
		}
	}
	return ""
}

type responsesUsage struct {
	InputTokens        int `json:"input_tokens"`
	OutputTokens       int `json:"output_tokens"`
	TotalTokens        int `json:"total_tokens"`
	InputTokensDetails struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"input_tokens_details"`
}

func (r responsesUsage) unified() usage {
	var u usage
	u.PromptTokens = r.InputTokens
	u.CompletionTokens = r.OutputTokens
	if r.TotalTokens > 0 {
		u.TotalTokens = r.TotalTokens
	} else {
		u.TotalTokens = r.InputTokens + r.OutputTokens
	}
	u.PromptTokensDetails.CachedTokens = r.InputTokensDetails.CachedTokens
	return u
}

func parseResponsesAnswer(body []byte) (*usage, error) {
	var parsed struct {
		Object string          `json:"object"`
		Usage  *responsesUsage `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	if parsed.Object != "" && parsed.Object != "response" {
		return nil, fmt.Errorf("예상하지 못한 Responses object: %q", parsed.Object)
	}
	if parsed.Usage == nil {
		return nil, nil
	}
	u := parsed.Usage.unified()
	return &u, nil
}

// responsesStreamHook은 OpenAI Responses SSE 이벤트를 그대로 중계하면서
// response.completed / response.incomplete의 사용량을 읽고 마스킹된 개인정보를 복원한다.
type responsesStreamHook struct {
	mask *mask
	used *usage
	held map[string]string // item_id + kind별 이름표 경계 버퍼
}

func newResponsesStreamHook(m *mask) *responsesStreamHook {
	return &responsesStreamHook{
		mask: m,
		held: map[string]string{},
	}
}

func (h *responsesStreamHook) usage() *usage { return h.used }

func (h *responsesStreamHook) process(ev sseEvent) (out []sseEvent, hasContent bool, progress bool, done bool, errMsg string, err error) {
	if string(bytes.TrimSpace(ev.Data)) == "[DONE]" {
		return []sseEvent{ev}, false, false, true, "", nil
	}

	var meta struct {
		Type         string `json:"type"`
		ItemID       string `json:"item_id"`
		ContentIndex int    `json:"content_index"`
		Delta        string `json:"delta"`
		Item         struct {
			Type string `json:"type"`
		} `json:"item"`
		Response struct {
			Usage *responsesUsage `json:"usage"`
			Error *struct {
				Message string `json:"message"`
			} `json:"error"`
		} `json:"response"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
	}
	if err := json.Unmarshal(ev.Data, &meta); err != nil {
		return nil, false, false, false, "", err
	}

	eventType := meta.Type
	if eventType == "" {
		eventType = ev.Event
	}
	if ev.Event == "" && eventType != "" {
		ev.Event = eventType
	}

	switch eventType {
	case "response.output_item.added":
		return []sseEvent{ev}, false, meta.Item.Type == "reasoning", false, "", nil

	case "response.reasoning_summary_text.delta", "response.reasoning_text.delta",
		"response.reasoning_summary_part.added", "response.reasoning_summary_text.done":
		return []sseEvent{ev}, false, true, false, "", nil

	case "response.output_text.delta", "response.function_call_arguments.delta":
		hasContent = meta.Delta != ""
		if len(h.mask.numbers) == 0 {
			return []sseEvent{ev}, hasContent, false, false, "", nil
		}
		key := fmt.Sprintf("%s:%s:%d", eventType, meta.ItemID, meta.ContentIndex)
		restored, suppress, err := h.restoreDeltaEvent(ev, key)
		if err != nil {
			return nil, false, false, false, "", err
		}
		if suppress {
			return nil, false, false, false, "", nil
		}
		return []sseEvent{restored}, true, false, false, "", nil

	case "response.output_text.done", "response.function_call_arguments.done":
		if len(h.mask.numbers) == 0 {
			return []sseEvent{ev}, false, false, false, "", nil
		}
		deltaType := strings.TrimSuffix(eventType, ".done") + ".delta"
		key := fmt.Sprintf("%s:%s:%d", deltaType, meta.ItemID, meta.ContentIndex)
		var events []sseEvent
		if pending := h.held[key]; pending != "" {
			delete(h.held, key)
			flushed, _ := h.mask.restore(pending, true)
			if flushed != "" {
				events = append(events, makeResponsesDeltaEvent(deltaType, meta.ItemID, meta.ContentIndex, flushed))
				hasContent = true
			}
		}
		restoredData, err := h.mask.restoreAnswer(ev.Data)
		if err != nil {
			return nil, false, false, false, "", err
		}
		events = append(events, sseEvent{Event: ev.Event, Data: restoredData})
		return events, hasContent, false, false, "", nil

	case "response.content_part.done", "response.output_item.done":
		if len(h.mask.numbers) == 0 {
			return []sseEvent{ev}, false, false, false, "", nil
		}
		restoredData, err := h.mask.restoreAnswer(ev.Data)
		if err != nil {
			return nil, false, false, false, "", err
		}
		return []sseEvent{{Event: ev.Event, Data: restoredData}}, false, false, false, "", nil

	case "response.completed", "response.incomplete":
		if meta.Response.Usage != nil {
			u := meta.Response.Usage.unified()
			h.used = &u
		}
		if len(h.mask.numbers) > 0 {
			restoredData, err := h.mask.restoreAnswer(ev.Data)
			if err != nil {
				return nil, false, false, false, "", err
			}
			ev.Data = restoredData
		}
		return []sseEvent{ev}, false, false, true, "", nil

	case "response.failed":
		if meta.Response.Usage != nil {
			u := meta.Response.Usage.unified()
			h.used = &u
		}
		msg := "LLM 공급사에서 응답 생성에 실패했습니다"
		if meta.Response.Error != nil && meta.Response.Error.Message != "" {
			msg = meta.Response.Error.Message
		}
		return nil, false, false, false, msg, nil

	case "error":
		msg := "LLM 공급사에서 오류가 발생했습니다"
		if meta.Error != nil && meta.Error.Message != "" {
			msg = meta.Error.Message
		} else if meta.Message != "" {
			msg = meta.Message
		}
		return nil, false, false, false, msg, nil
	}

	return []sseEvent{ev}, false, false, false, "", nil
}

func (h *responsesStreamHook) restoreDeltaEvent(ev sseEvent, key string) (sseEvent, bool, error) {
	var payload object
	dec := json.NewDecoder(bytes.NewReader(ev.Data))
	dec.UseNumber()
	if err := dec.Decode(&payload); err != nil {
		return sseEvent{}, false, err
	}
	raw, _ := payload["delta"].(string)
	restored, held := h.mask.restore(h.held[key]+raw, false)
	delete(h.held, key)
	if held != "" {
		h.held[key] = held
	}
	if restored == "" {
		return sseEvent{}, true, nil
	}
	payload["delta"] = restored
	encoded, err := encode(payload)
	if err != nil {
		return sseEvent{}, false, err
	}
	return sseEvent{Event: ev.Event, Data: encoded}, false, nil
}

func makeResponsesDeltaEvent(deltaType, itemID string, contentIndex int, value string) sseEvent {
	body := object{"type": deltaType, "item_id": itemID, "delta": value}
	if deltaType == "response.output_text.delta" {
		body["content_index"] = contentIndex
	}
	data, _ := encode(body)
	return sseEvent{Event: deltaType, Data: data}
}
