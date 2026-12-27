package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"strings"
	"time"
)

const (
	maxRequestBytes  = 10 << 20 // 10MB
	maxResponseBytes = 50 << 20 // 50MB
	statusClientGone = 499      // 서비스가 답변을 다 받기 전에 연결을 끊음
)

// provider는 LLM 공급사의 주소와 형식이다.
type provider struct {
	BaseURL  string
	NeedsKey bool // 등록된 공급사 키가 있어야 한다. 가짜 LLM은 키가 없다
	Claude   bool // Claude 형식으로 주고받는다. false면 OpenAI 형식이다
}

// gateway는 질문을 LLM에 전달하는 데 필요한 것을 모아 둔다.
type gateway struct {
	providers map[string]provider // 설정된 공급사만 들어 있다
	client    *http.Client
	findModel findModel
	findKey   findProviderKey
	check     checkNumbers
	save      saveLog
	timeout   time.Duration // 요청 하나에 허용하는 최대 시간
}

// chat은 질문을 받아 LLM에 전달하고 답변을 돌려준다. requireKey 뒤에서 실행된다.
func (g *gateway) chat(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	id := newRequestID()
	w.Header().Set("X-Request-ID", id)

	// 1. 요청이 올바른지 확인한다
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "요청은 10MB를 넘을 수 없습니다")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", "요청 본문을 읽지 못했습니다")
		return
	}
	req, err := parseChat(body)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}

	// 2. 별칭으로 실제 모델과 공급사를 찾는다
	findCtx, cancelFind := context.WithTimeout(r.Context(), 3*time.Second)
	defer cancelFind()
	m, err := g.findModel(findCtx, req.Alias)
	if errors.Is(err, errModelNotFound) {
		writeError(w, http.StatusNotFound, "invalid_request_error", "model_not_found", "등록되지 않은 모델입니다: "+req.Alias)
		return
	}
	if err != nil {
		// 별칭이 없는 것이 아니라 확인하지 못한 것이므로 404가 아닌 503을 보낸다
		log.Printf("별칭 확인 실패: id=%s: %v", id, err)
		writeError(w, http.StatusServiceUnavailable, "server_error", "model_check_unavailable", "지금은 모델을 확인할 수 없습니다. 잠시 후 다시 시도하세요")
		return
	}

	// 여기부터는 거부한 요청도 필요하면 기록한다. 실제 모델은 LLM을 호출할 때 채운다
	entry := requestLog{ID: id, Caller: callerFrom(r.Context()), Prism: req.Prism, Alias: req.Alias, Stream: req.Stream}
	record := func() {
		entry.LatencyMS = time.Since(start).Milliseconds()
		g.record(r.Context(), entry)
	}

	// 3. 개인정보 번호를 찾아 차단하거나 이름표로 바꾼다. 확인하지 못하면 보내지 않는다
	masked, err := g.check(&req)
	if err != nil {
		var blocked errBlocked
		switch {
		case errors.Is(err, errNumberInLabel): // 기록하면 번호가 DB에 남으므로 기록하지 않는다
			writeError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
			return
		case errors.As(err, &blocked):
			entry.PersonalInfo = masked.Counts
			entry.reject(w, http.StatusBadRequest, "personal_info_blocked", blocked.Error())
		default:
			log.Printf("번호 검사 실패: id=%s: %v", id, err)
			entry.Prism = prismInfo{} // 검사하지 못한 글은 기록하지 않는다
			entry.fail(w, http.StatusServiceUnavailable, "privacy_check_unavailable", "개인정보를 검사하지 못해 요청을 보내지 않았습니다. 잠시 후 다시 시도하세요")
		}
		record()
		return
	}
	entry.PersonalInfo = masked.Counts

	// 4. 이 키로 쓸 수 있는 모델인지, 공급사 키가 있는지 확인한다
	if !entry.Caller.canUse(req.Alias) {
		entry.reject(w, http.StatusForbidden, "model_not_allowed", "이 Prism 키로는 쓸 수 없는 모델입니다: "+req.Alias)
		record()
		return
	}
	p, ok := g.providers[m.Provider]
	if !ok {
		writeError(w, http.StatusServiceUnavailable, "server_error", "provider_not_configured", "이 모델의 공급사가 아직 설정되지 않았습니다")
		return
	}

	key := ""
	if p.NeedsKey {
		keyCtx, cancelKey := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancelKey()
		key, err = g.findKey(keyCtx, m.Provider)
		if errors.Is(err, errNoProviderKey) {
			writeError(w, http.StatusServiceUnavailable, "server_error", "provider_not_configured", "이 모델의 공급사 키가 아직 등록되지 않았습니다")
			return
		}
		if err != nil {
			log.Printf("공급사 키 확인 실패: id=%s provider=%s: %v", id, m.Provider, err)
			writeError(w, http.StatusServiceUnavailable, "server_error", "provider_key_unavailable", "지금은 공급사 키를 확인할 수 없습니다. 잠시 후 다시 시도하세요")
			return
		}
	}

	// 5. 공급사에 맞는 형식으로 요청을 만든다
	out, ignored, err := p.newRequest(m, req, key)
	if err != nil {
		var reason errUnsupported
		if errors.As(err, &reason) {
			writeError(w, http.StatusBadRequest, "invalid_request_error", "unsupported_parameter", reason.Error())
			return
		}
		log.Printf("요청 만들기 실패: id=%s: %v", id, err)
		writeError(w, http.StatusInternalServerError, "server_error", "internal_error", "요청을 처리하지 못했습니다")
		return
	}
	if len(ignored) > 0 {
		w.Header().Set("X-Prism-Ignored-Params", strings.Join(ignored, ", "))
	}

	// 6. 여기부터는 성공하든 실패하든 기록을 남긴다
	entry.Model = m
	defer record()

	// 7. LLM을 호출하고 답변을 돌려준다
	ctx, cancel := context.WithTimeout(r.Context(), g.timeout)
	defer cancel()
	resp, err := g.client.Do(out.WithContext(ctx))
	if err != nil {
		entry.failCall(ctx, w, r, err)
		return
	}
	defer resp.Body.Close()

	switch {
	case resp.StatusCode != http.StatusOK:
		entry.relayError(w, resp)
	case req.Stream:
		translate := passThrough
		if p.Claude {
			translate = new(claudeStream).translate
		}
		entry.relayStream(ctx, w, r, resp.Body, translate, newStreamRestorer(masked).next, req.WantUsage, start)
	default:
		read := answerFromOpenAI
		if p.Claude {
			read = answerFromClaude
		}
		entry.relayAnswer(ctx, w, r, resp.Body, read, masked.restoreAnswer)
	}
}

// newRequest는 LLM 공급사에 보낼 요청을 만든다. 서비스의 Prism 키 대신 공급사의 키를 쓴다.
// ignored는 이 공급사가 받지 않아 빼고 보내는 항목이다.
func (p provider) newRequest(m model, req chatRequest, key string) (out *http.Request, ignored []string, err error) {
	var body []byte
	path := "/chat/completions"
	if p.Claude {
		path = "/messages"
		body, ignored, err = req.claudeBody(m)
	} else {
		body, err = req.bodyFor(m)
	}
	if err != nil {
		return nil, nil, err
	}
	out, err = http.NewRequest(http.MethodPost, strings.TrimRight(p.BaseURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	if p.Claude {
		out.Header.Set("anthropic-version", "2026-10-21")
		out.Header.Set("x-api-key", key)
	} else if key != "" {
		out.Header.Set("Authorization", "Bearer "+key)
	}
	return out, ignored, nil
}

// answerFromOpenAI는 답변을 그대로 두고 사용량만 읽는다. 서비스가 쓰는 형식과 같기 때문이다.
func answerFromOpenAI(body []byte) ([]byte, *usage, error) {
	var parsed struct {
		Usage *usage `json:"usage"`
	}
	err := json.Unmarshal(body, &parsed)
	return body, parsed.Usage, err
}

// relayAnswer는 완성된 답변을 한 번에 전달한다. read는 공급사의 답변을 OpenAI 형식으로 바꾸고, restore는 가린 번호를 되돌린다.
func (e *requestLog) relayAnswer(ctx context.Context, w http.ResponseWriter, r *http.Request, body io.Reader, read func([]byte) ([]byte, *usage, error), restore func([]byte) ([]byte, error)) {
	answer, err := io.ReadAll(io.LimitReader(body, maxResponseBytes))
	if err != nil {
		e.failCall(ctx, w, r, err)
		return
	}
	answer, e.Usage, err = read(answer)
	if err == nil {
		answer, err = restore(answer)
	}
	if err != nil {
		log.Printf("답변 형식 오류: id=%s provider=%s: %v", e.ID, e.Model.Provider, err)
		e.fail(w, http.StatusBadGateway, "provider_invalid_response", "LLM 공급사의 답변 형식이 올바르지 않습니다")
		return
	}
	e.Status = http.StatusOK
	w.Header().Set("Content-Type", "application/json")
	w.Write(answer)
}

// relayError는 LLM 공급사가 보낸 오류를 전달한다.
func (e *requestLog) relayError(w http.ResponseWriter, resp *http.Response) {
	// 오류 내용에는 질문이나 키 일부가 있을 수 있어 로그에는 번호만 남긴다
	log.Printf("LLM 공급사 오류: id=%s provider=%s status=%d", e.ID, e.Model.Provider, resp.StatusCode)

	// 401 등은 Prism의 설정 문제다. 그대로 보내면 서비스가 자기 키가 틀렸다고 오해한다
	kind, code := "invalid_request_error", "provider_rejected_request"
	switch resp.StatusCode {
	case http.StatusBadRequest, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
	case http.StatusTooManyRequests:
		kind, code = "rate_limit_error", "provider_rate_limited"
		if after := resp.Header.Get("Retry-After"); after != "" {
			w.Header().Set("Retry-After", after)
		}
	default:
		e.fail(w, http.StatusBadGateway, "provider_error", "LLM 공급사에서 오류가 발생했습니다")
		return
	}

	// 서비스가 고칠 수 있는 오류는 공급사의 설명만 옮겨 담는다. 모양과 코드는 공급사와 관계없이 같다
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	message := "LLM 공급사가 요청을 거부했습니다"
	if json.Unmarshal(body, &parsed) == nil && parsed.Error.Message != "" {
		message = parsed.Error.Message
	}
	e.Status, e.ErrorCode = resp.StatusCode, code
	writeError(w, resp.StatusCode, kind, code, message)
}

// failCall은 LLM과 통신하다 실패했을 때 원인을 구분한다.
func (e *requestLog) failCall(ctx context.Context, w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case r.Context().Err() != nil:
		e.Status, e.ErrorCode = statusClientGone, "client_disconnected"
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		e.fail(w, http.StatusGatewayTimeout, "provider_timeout", "LLM 공급사가 제한 시간 안에 답하지 않았습니다")
	default:
		log.Printf("LLM 호출 실패: id=%s provider=%s: %v", e.ID, e.Model.Provider, err)
		e.fail(w, http.StatusBadGateway, "provider_unreachable", "LLM 공급사에 연결할 수 없습니다")
	}
}

// reject는 서비스가 고쳐야 하는 요청을 거부한다.
func (e *requestLog) reject(w http.ResponseWriter, status int, code, message string) {
	e.Status, e.ErrorCode = status, code
	writeError(w, status, "invalid_request_error", code, message)
}

// fail은 Prism이나 공급사의 문제를 알린다.
func (e *requestLog) fail(w http.ResponseWriter, status int, code, message string) {
	e.Status, e.ErrorCode = status, code
	writeError(w, status, "server_error", code, message)
}
