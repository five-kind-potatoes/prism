package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"
)

// messages는 Claude Code가 쓰는 Anthropic Messages API(POST /v1/messages)를 처리한다.
// 요청·응답의 Anthropic 네이티브 형식을 그대로 살리면서 Prism의 키 인증, 별칭 치환, 보안, 예산, 기록을 적용한다.
func (g *gateway) messages(w http.ResponseWriter, r *http.Request) {
	g.passthrough(w, r, anthropicMessagesSpec())
}

// countTokens는 Claude Code가 컨텍스트 길이를 미리 재는 POST /v1/messages/count_tokens를 중계한다.
// 무료 API이므로 예산 차감 없이 키 인증, 별칭 치환, 공급사 키 교체만 수행한다.
func (g *gateway) countTokens(w http.ResponseWriter, r *http.Request) {
	id := newRequestID()
	w.Header().Set("X-Request-ID", id)

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeAnthropicError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "요청은 10MB를 넘을 수 없습니다")
			return
		}
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", "요청 본문을 읽지 못했습니다")
		return
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", "요청 본문이 올바른 JSON 객체가 아닙니다")
		return
	}
	var alias string
	if json.Unmarshal(fields["model"], &alias) != nil || !validLabel(alias) || alias == "" {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", "model에 모델 이름을 적어야 합니다")
		return
	}
	alias = stripClaudeContextSuffix(alias)
	if alias != autoAlias {
		writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", "Claude Code·Codex에서는 Auto Router(prism-auto)만 사용할 수 있습니다")
		return
	}
	caller := callerFrom(r.Context())
	if !caller.canUse(autoAlias) {
		writeAnthropicError(w, http.StatusForbidden, "invalid_request_error", "model_not_allowed", "이 Prism 키로는 쓸 수 없는 모델입니다: "+autoAlias)
		return
	}
	// 토큰 수 계산 요청에도 민감정보가 포함될 수 있어 차단/마스킹을 동일하게 적용한다.
	if _, err := g.check(r.Context(), &chatRequest{fields: fields}); err != nil {
		var blocked errBlocked
		if errors.As(err, &blocked) {
			writeAnthropicError(w, http.StatusBadRequest, "invalid_request_error", "personal_info_blocked", blocked.forTools())
			return
		}
		writeAnthropicError(w, http.StatusServiceUnavailable, "server_error", "privacy_check_unavailable", "개인정보를 검사하지 못해 요청을 보내지 않았습니다. 잠시 후 다시 시도하세요")
		return
	}

	routeReq := chatRequest{Alias: autoAlias, fields: fields}
	if converted, convErr := anthropicToChatRequest(nativeRequest{Alias: autoAlias, Fields: fields}, model{}); convErr == nil {
		routeReq = converted
	}
	routedAlias := g.chooseAlias(r.Context(), routeReq).Alias
	if !caller.canUse(routedAlias) {
		writeAnthropicError(w, http.StatusForbidden, "invalid_request_error", "model_not_allowed", "이 Prism 키로는 쓸 수 없는 모델입니다: "+routedAlias)
		return
	}

	findCtx, cancelFind := context.WithTimeout(r.Context(), 3*time.Second)
	m, err := g.findModel(findCtx, routedAlias)
	cancelFind()
	if errors.Is(err, errModelNotFound) {
		writeAnthropicError(w, http.StatusNotFound, "invalid_request_error", "model_not_found", "등록되지 않은 모델입니다: "+routedAlias)
		return
	}
	if err != nil {
		log.Printf("별칭 확인 실패: id=%s: %v", id, err)
		writeAnthropicError(w, http.StatusServiceUnavailable, "server_error", "model_check_unavailable", "지금은 모델을 확인할 수 없습니다. 잠시 후 다시 시도하세요")
		return
	}

	// 비-Anthropic 공급사(사내 vLLM, Gemini, OpenAI 등)는 전용 count_tokens API가 없으므로 근사치를 돌려준다.
	if !isAnthropicProvider(m.Provider) {
		writeJSON(w, http.StatusOK, object{"input_tokens": max(1, len(body)/4)})
		return
	}

	p, key, failed := g.connect(r.Context(), m)
	if failed != nil {
		writeAnthropicError(w, failed.status, failed.kind, failed.code, failed.message)
		return
	}
	outBody, err := marshalNativeBody(fields, m.Name)
	if err != nil {
		writeAnthropicError(w, http.StatusInternalServerError, "server_error", "internal_error", "요청을 처리하지 못했습니다")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	out, err := buildAnthropicRequest(r, p, "/messages/count_tokens", key, outBody)
	if err != nil {
		writeAnthropicError(w, http.StatusInternalServerError, "server_error", "internal_error", "요청을 처리하지 못했습니다")
		return
	}
	resp, err := g.client.Do(out.WithContext(ctx))
	if err != nil {
		writeAnthropicError(w, http.StatusBadGateway, "server_error", "provider_unreachable", "LLM 공급사에 연결할 수 없습니다")
		return
	}
	defer resp.Body.Close()

	respBody, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		writeAnthropicError(w, http.StatusBadGateway, "server_error", "provider_error", "LLM 공급사의 응답을 읽지 못했습니다")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(resp.StatusCode)
	w.Write(respBody)
}

func isAnthropicProvider(name string) bool {
	return name == "anthropic" || name == "fake-claude"
}

// stripClaudeContextSuffix는 Claude Code가 커스텀 모델 별칭 뒤에 붙이는 컨텍스트 표시([1m] 등)를 떼어낸다.
// Prism 별칭은 영문·숫자·._-만 허용하므로 대괄호 접미사가 겹치지 않는다.
func stripClaudeContextSuffix(alias string) string {
	if i := strings.IndexByte(alias, '['); i > 0 && strings.HasSuffix(alias, "]") {
		return alias[:i]
	}
	return alias
}

func anthropicMessagesSpec() nativeSpec {
	return nativeSpec{
		defaultTask:      "anthropic-messages",
		maxTokensFields:  []string{"max_tokens"},
		normalizeAlias:   stripClaudeContextSuffix,
		providerMismatch: "POST /v1/messages는 Anthropic 계열 모델 별칭만 사용할 수 있습니다",
		validate:         validateAnthropicMessages,
		allowProvider:    isAnthropicProvider,
		unpredictable:    unpredictableAnthropic,
		buildRequest: func(r *http.Request, p provider, _ model, apiKey string, body []byte) (*http.Request, error) {
			return buildAnthropicRequest(r, p, "/messages", apiKey, body)
		},
		parseAnswer:   parseAnthropicAnswer,
		newStreamHook: func(m *mask) nativeStreamHook { return newAnthropicStreamHook(m) },
		bridge:        anthropicBridge(),
		writeErr:      writeAnthropicError,
		writeStreamErr: func(w http.ResponseWriter, kind, code, message string) {
			errType := anthropicErrorType(http.StatusBadGateway, kind, code)
			payload, _ := json.Marshal(object{
				"type":  "error",
				"error": object{"type": errType, "message": message},
			})
			fmt.Fprintf(w, "event: error\ndata: %s\n\n", payload)
			http.NewResponseController(w).Flush()
		},
	}
}

func validateAnthropicMessages(fields map[string]json.RawMessage) error {
	var messages []json.RawMessage
	if json.Unmarshal(fields["messages"], &messages) != nil || len(messages) == 0 {
		return errors.New("messages에 메시지를 하나 이상 넣어야 합니다")
	}
	return nil
}

func buildAnthropicRequest(r *http.Request, p provider, path, apiKey string, body []byte) (*http.Request, error) {
	target := strings.TrimRight(p.BaseURL, "/") + path
	if r.URL != nil && r.URL.RawQuery != "" {
		target += "?" + r.URL.RawQuery
	}
	out, err := http.NewRequest(http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	version := r.Header.Get("anthropic-version")
	if version == "" {
		version = defaultClaudeAdapter.version()
	}
	out.Header.Set("anthropic-version", version)
	if beta := r.Header.Get("anthropic-beta"); beta != "" {
		out.Header.Set("anthropic-beta", beta)
	}
	if apiKey != "" {
		out.Header.Set("x-api-key", apiKey)
	}
	return out, nil
}

// unpredictableAnthropic은 예산 차단 팀에서 사전 최대 비용을 계산할 수 없는 Anthropic 옵션을 찾아낸다.
func unpredictableAnthropic(fields map[string]json.RawMessage) string {
	var tier string
	if raw := fields["service_tier"]; !isNull(raw) {
		if json.Unmarshal(raw, &tier) != nil || !slices.Contains([]string{"auto", "standard_only"}, tier) {
			return "service_tier"
		}
	}
	var tools []struct {
		Type string `json:"type"`
	}
	if raw := fields["tools"]; !isNull(raw) {
		if json.Unmarshal(raw, &tools) != nil {
			return "tools"
		}
		for _, tool := range tools {
			if strings.HasPrefix(tool.Type, "web_search") || strings.HasPrefix(tool.Type, "web_fetch") {
				return "tools의 " + tool.Type
			}
		}
	}
	return ""
}

func parseAnthropicAnswer(body []byte) (*usage, error) {
	var parsed struct {
		Type  string       `json:"type"`
		Usage *claudeUsage `json:"usage"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, err
	}
	if parsed.Type != "" && parsed.Type != "message" {
		return nil, fmt.Errorf("예상하지 못한 Anthropic 응답 type: %q", parsed.Type)
	}
	if parsed.Usage == nil {
		return nil, nil
	}
	u := parsed.Usage.unified()
	return &u, nil
}

// anthropicStreamHook은 Anthropic 네이티브 SSE 이벤트를 그대로 중계하면서
// 토큰 사용량(캐시 포함)을 누적하고, 마스킹된 개인정보 이름표를 조각 경계에서도 복원한다.
type anthropicStreamHook struct {
	mask          *mask
	used          claudeUsage
	hasFinalUsage bool // message_delta의 최종 output_tokens를 받았는지 (message_start의 임시 1토큰은 제외)
	held          map[int]string // 블록 인덱스별로 이름표 시작일 수 있어 보류한 글자
	heldType      map[int]string // "text_delta" 또는 "input_json_delta"
}

func newAnthropicStreamHook(m *mask) *anthropicStreamHook {
	return &anthropicStreamHook{
		mask:     m,
		held:     map[int]string{},
		heldType: map[int]string{},
	}
}

func (h *anthropicStreamHook) usage() *usage {
	if !h.hasFinalUsage {
		return nil
	}
	u := h.used.unified()
	return &u
}

func (h *anthropicStreamHook) process(ev sseEvent) (out []sseEvent, hasContent bool, done bool, errMsg string, err error) {
	var meta struct {
		Type    string `json:"type"`
		Index   int    `json:"index"`
		Message struct {
			Usage *claudeUsage `json:"usage"`
		} `json:"message"`
		Delta struct {
			Type        string `json:"type"`
			Text        string `json:"text"`
			PartialJSON string `json:"partial_json"`
			Thinking    string `json:"thinking"`
		} `json:"delta"`
		Usage json.RawMessage `json:"usage"`
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(ev.Data, &meta); err != nil {
		return nil, false, false, "", err
	}

	eventType := meta.Type
	if eventType == "" {
		eventType = ev.Event
	}
	if ev.Event == "" && eventType != "" {
		ev.Event = eventType
	}

	switch eventType {
	case "message_start":
		// message_start의 output_tokens(보통 1)는 시작 placeholder이므로 최종 사용량으로 확정하지 않고
		// 입력·캐시 토큰만 보관해 두었다가 message_delta가 도착했을 때 합산한다.
		if meta.Message.Usage != nil {
			h.used = *meta.Message.Usage
		}
		return []sseEvent{ev}, false, false, "", nil

	case "content_block_delta":
		hasContent = meta.Delta.Text != "" || meta.Delta.PartialJSON != "" || meta.Delta.Thinking != ""
		if len(h.mask.numbers) == 0 {
			return []sseEvent{ev}, hasContent, false, "", nil
		}
		if meta.Delta.Type != "text_delta" && meta.Delta.Type != "input_json_delta" {
			return []sseEvent{ev}, hasContent, false, "", nil
		}
		restored, suppress, err := h.restoreDelta(ev, meta.Index, meta.Delta.Type)
		if err != nil {
			return nil, false, false, "", err
		}
		if suppress {
			return nil, false, false, "", nil
		}
		return []sseEvent{restored}, true, false, "", nil

	case "content_block_stop":
		var events []sseEvent
		if pending := h.held[meta.Index]; pending != "" {
			deltaType := h.heldType[meta.Index]
			delete(h.held, meta.Index)
			delete(h.heldType, meta.Index)
			flushed, _ := h.mask.restore(pending, true)
			if flushed != "" {
				events = append(events, makeAnthropicDeltaEvent(meta.Index, deltaType, flushed))
				hasContent = true
			}
		}
		events = append(events, ev)
		return events, hasContent, false, "", nil

	case "message_delta":
		if !isNull(meta.Usage) {
			if err := json.Unmarshal(meta.Usage, &h.used); err != nil {
				return nil, false, false, "", err
			}
			h.hasFinalUsage = true
		}
		return []sseEvent{ev}, false, false, "", nil

	case "message_stop":
		return []sseEvent{ev}, false, true, "", nil

	case "error":
		msg := meta.Error.Message
		if msg == "" {
			msg = "LLM 공급사에서 오류가 발생했습니다"
		}
		return nil, false, false, msg, nil
	}

	return []sseEvent{ev}, false, false, "", nil
}

func (h *anthropicStreamHook) restoreDelta(ev sseEvent, index int, deltaType string) (sseEvent, bool, error) {
	field := "text"
	if deltaType == "input_json_delta" {
		field = "partial_json"
	}
	var payload object
	dec := json.NewDecoder(bytes.NewReader(ev.Data))
	dec.UseNumber()
	if err := dec.Decode(&payload); err != nil {
		return sseEvent{}, false, err
	}
	delta, _ := payload["delta"].(object)
	raw, _ := delta[field].(string)
	restored, held := h.mask.restore(h.held[index]+raw, false)
	delete(h.held, index)
	delete(h.heldType, index)
	if held != "" {
		h.held[index] = held
		h.heldType[index] = deltaType
	}
	if restored == "" {
		return sseEvent{}, true, nil
	}
	delta[field] = restored
	encoded, err := encode(payload)
	if err != nil {
		return sseEvent{}, false, err
	}
	return sseEvent{Event: ev.Event, Data: encoded}, false, nil
}

func makeAnthropicDeltaEvent(index int, deltaType, value string) sseEvent {
	field := "text"
	if deltaType == "input_json_delta" {
		field = "partial_json"
	}
	data, _ := encode(object{
		"type":  "content_block_delta",
		"index": index,
		"delta": object{"type": deltaType, field: value},
	})
	return sseEvent{Event: "content_block_delta", Data: data}
}
