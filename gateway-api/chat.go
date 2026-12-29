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
	Custom   bool // 관리자가 콘솔에서 추가했다. OpenAI 형식이다
}

// gateway는 질문을 LLM에 전달하는 데 필요한 것을 모아 둔다.
type gateway struct {
	providers     map[string]provider // 코드에 적어 둔 공급사. 여기 없으면 findProvider로 찾는다
	findProvider  findProvider
	client        *http.Client
	outside       *http.Client // 추가한 공급사를 부를 때 쓴다. 공개 주소에만 연결한다
	fakeURL       string       // 가짜 LLM의 주소. 추가한 공급사라도 이 주소만은 내부망을 허용한다
	findModel     findModel
	findFallbacks findFallbacks
	findKey       findProviderKey
	check         checkNumbers
	limits        limiter
	budget        budget
	health        *health
	save          saveLog

	timeout         time.Duration // 요청 하나에 허용하는 최대 시간
	firstTokenLimit time.Duration
	answerLimit     time.Duration
	retryWaits      []time.Duration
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

	// 4. 이 키로 쓸 수 있는 모델인지, 최대 비용을 계산할 수 있는지 확인한다
	if !entry.Caller.canUse(req.Alias) {
		entry.reject(w, http.StatusForbidden, "model_not_allowed", "이 Prism 키로는 쓸 수 없는 모델입니다: "+req.Alias)
		record()
		return
	}
	if entry.Caller.Limits.hasCap() {
		if name := req.unpredictable(); name != "" {
			entry.reject(w, http.StatusBadRequest, "cost_not_predictable", "최대 비용을 미리 계산할 수 없는 항목이 있어, 예산을 다 쓰면 차단하는 팀에서는 쓸 수 없습니다: "+name)
			record()
			return
		}
	}

	// 5. 예산에서 최대 비용을 빼고 LLM을 호출한다. 실패하면 재시도하거나 대체 API로 보내고, 끝나면 정산하고 기록한다
	g.answer(&conversation{w: w, r: r, req: req, masked: masked, entry: &entry, start: start}, m)
}

// newRequest는 LLM 공급사에 보낼 요청을 만든다. 서비스의 Prism 키 대신 공급사의 키를 쓴다.
// size는 본문의 바이트 수이고, ignored는 이 공급사가 받지 않아 빼고 보내는 항목이다.
func (p provider) newRequest(m model, req chatRequest, key string) (out *http.Request, size int, ignored []string, err error) {
	var body []byte
	path := "/chat/completions"
	if p.Claude {
		path = "/messages"
		body, ignored, err = req.claudeBody(m)
	} else {
		if p.Custom {
			req = req.withMaxTokens()
		}
		body, err = req.bodyFor(m)
	}
	if err != nil {
		return nil, 0, nil, err
	}
	out, err = http.NewRequest(http.MethodPost, strings.TrimRight(p.BaseURL, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, 0, nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	if p.Claude {
		out.Header.Set("anthropic-version", "2026-10-21")
		out.Header.Set("x-api-key", key)
	} else if key != "" {
		out.Header.Set("Authorization", "Bearer "+key)
	}
	return out, len(body), ignored, nil
}

// readAnswer는 완성된 답변을 OpenAI 형식으로 읽는다.
func (p provider) readAnswer(body []byte) ([]byte, *usage, error) {
	if p.Claude {
		return answerFromClaude(body)
	}
	return answerFromOpenAI(body)
}

// answerFromOpenAI는 답변을 그대로 두고 사용량만 읽는다. 서비스가 쓰는 형식과 같기 때문이다.
func answerFromOpenAI(body []byte) ([]byte, *usage, error) {
	var parsed struct {
		Usage *usage `json:"usage"`
	}
	err := json.Unmarshal(body, &parsed)
	return body, parsed.Usage, err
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
