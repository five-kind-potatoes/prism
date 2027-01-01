package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"strings"
	"time"
)

// sseEvent는 네이티브 스트리밍(Anthropic Messages, OpenAI Responses)의 SSE 이벤트 한 묶음이다.
type sseEvent struct {
	Event string
	Data  []byte
}

// nativeStreamHook은 프로토콜별 SSE 이벤트를 검사·복원하고 사용량과 종료 여부를 추적한다.
type nativeStreamHook interface {
	process(ev sseEvent) (out []sseEvent, hasContent bool, done bool, errMsg string, err error)
	usage() *usage
}

// chatToNativeStream은 통합 OpenAI 스트림 조각을 네이티브 프로토콜 SSE 이벤트로 변환한다.
type chatToNativeStream interface {
	emit(openAIChunk []byte) (out []sseEvent, hasContent bool, done bool, errMsg string, err error)
	usage() *usage
}

// nativeBridge는 네이티브 프로토콜(/v1/messages, /v1/responses)을
// 다른 공급사(vLLM, Gemini, OpenAI/Anthropic 교차 호출 등)용 통합 providerAdapter와 연결한다.
type nativeBridge struct {
	toChatRequest    func(req nativeRequest, target model) (chatRequest, error)
	fromChatAnswer   func(alias string, openAIJSON []byte, used *usage) ([]byte, error)
	newStreamEmitter func(alias string) chatToNativeStream
}

// nativeSpec은 네이티브 Passthrough 엔드포인트(/v1/messages, /v1/responses)의 프로토콜 차이를 정의한다.
type nativeSpec struct {
	source           string // 학습용 보안 로그에 남기는 주소 이름
	defaultTask      string
	maxTokensFields  []string
	normalizeAlias   func(alias string) string
	providerMismatch string
	validate         func(fields map[string]json.RawMessage) error
	allowProvider    func(provider string) bool
	allowFallback    func(fields map[string]json.RawMessage) bool
	requiresNative   func(fields map[string]json.RawMessage) bool
	unpredictable    func(fields map[string]json.RawMessage) string
	buildRequest     func(r *http.Request, p provider, m model, apiKey string, body []byte) (*http.Request, error)
	parseAnswer      func(body []byte) (*usage, error)
	newStreamHook    func(m *mask) nativeStreamHook
	bridge           *nativeBridge
	writeErr         func(w http.ResponseWriter, status int, kind, code, message string)
	writeStreamErr   func(w http.ResponseWriter, kind, code, message string)
}

// nativeRequest는 네이티브 프로토콜 요청에서 Prism이 공통으로 확인하는 최소 메타데이터다.
type nativeRequest struct {
	Alias     string
	Stream    bool
	MaxTokens int
	Task      string
	Fields    map[string]json.RawMessage
}

func parseNativeRequest(r *http.Request, body []byte, spec nativeSpec) (nativeRequest, error) {
	var req nativeRequest
	if err := json.Unmarshal(body, &req.Fields); err != nil || req.Fields == nil {
		return req, errors.New("요청 본문이 올바른 JSON 객체가 아닙니다")
	}
	if json.Unmarshal(req.Fields["model"], &req.Alias) != nil || !validLabel(req.Alias) || req.Alias == "" {
		return req, errors.New("model에 모델 이름을 적어야 합니다")
	}
	if spec.normalizeAlias != nil {
		req.Alias = spec.normalizeAlias(req.Alias)
	}
	if raw, ok := req.Fields["stream"]; ok && !isNull(raw) && json.Unmarshal(raw, &req.Stream) != nil {
		return req, errors.New("stream은 true 또는 false여야 합니다")
	}
	req.MaxTokens = toolMaxTokens
	for _, field := range spec.maxTokensFields {
		if raw := req.Fields[field]; !isNull(raw) {
			if json.Unmarshal(raw, &req.MaxTokens) != nil || req.MaxTokens < 1 || req.MaxTokens > 1_000_000 {
				return req, errors.New(field + "는 1부터 1000000까지의 정수여야 합니다")
			}
		}
	}
	if spec.validate != nil {
		if err := spec.validate(req.Fields); err != nil {
			return req, err
		}
	}
	req.Task = detectToolTask(r, spec.defaultTask)
	return req, nil
}

// detectToolTask는 User-Agent 헤더로 요청을 보낸 개발 도구(Claude Code, Codex 등)를 식별한다.
func detectToolTask(r *http.Request, fallback string) string {
	ua := strings.ToLower(r.Header.Get("User-Agent"))
	switch {
	case strings.Contains(ua, "claude-cli") || strings.Contains(ua, "claude-code"):
		return "claude-code"
	case strings.Contains(ua, "codex"):
		return "codex"
	default:
		return fallback
	}
}

// resolveNativeAlias는 코딩 도구 요청의 실제 대상 별칭을 결정한다.
// 키가 prism-auto를 허용하면 Auto Router로 라우팅하되, 선택된 별칭이 키 허용 목록에 없을 때는 허용된 후보로 폴백한다.
// 키에 prism-auto 없이 특정 별칭만 허용돼 있으면 요청한 별칭을 그대로 사용한다.
func (g *gateway) resolveNativeAlias(ctx context.Context, c caller, requested string, routeReq chatRequest) (alias string, routed bool, decision routeDecision) {
	if !c.canUse(autoAlias) {
		return requested, false, routeDecision{}
	}
	decision = g.chooseAlias(ctx, routeReq)
	if c.canUse(decision.Alias) {
		return decision.Alias, true, decision
	}
	for _, cand := range []string{requested, defaultSmartAlias, defaultFastAlias} {
		if cand != "" && cand != autoAlias && c.canUse(cand) {
			decision.Alias = cand
			return cand, true, decision
		}
	}
	for _, cand := range c.Aliases {
		if cand != "" && cand != autoAlias {
			decision.Alias = cand
			return cand, true, decision
		}
	}
	return decision.Alias, true, decision
}

// findNativeAlias는 previous_response_id처럼 네이티브 공급사가 필수인 요청에서
// Auto Router가 비-네이티브 모델을 골랐을 때, 키로 쓸 수 있고 연결 가능한 네이티브 별칭을 찾는다.
func (g *gateway) findNativeAlias(ctx context.Context, c caller, spec nativeSpec, origAlias, skipAlias string) (string, model, bool) {
	seen := map[string]bool{autoAlias: true}
	if skipAlias != "" {
		seen[skipAlias] = true
	}
	tryCandidate := func(alias string) (model, bool) {
		if alias == "" || seen[alias] || !c.canUse(alias) {
			return model{}, false
		}
		seen[alias] = true
		findCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		m, err := g.findModel(findCtx, alias)
		cancel()
		if err != nil || !spec.allowProvider(m.Provider) {
			return model{}, false
		}
		if _, _, connFail := g.connect(ctx, m); connFail != nil {
			return model{}, false
		}
		return m, true
	}

	for _, cand := range []string{origAlias, defaultSmartAlias, defaultFastAlias} {
		if m, ok := tryCandidate(cand); ok {
			return cand, m, true
		}
	}
	for _, cand := range c.Aliases {
		if m, ok := tryCandidate(cand); ok {
			return cand, m, true
		}
	}
	if g.listAliasInfos != nil {
		listCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		infos, err := g.listAliasInfos(listCtx)
		cancel()
		if err == nil {
			for _, info := range infos {
				if !spec.allowProvider(info.Provider) {
					continue
				}
				if m, ok := tryCandidate(info.Alias); ok {
					return info.Alias, m, true
				}
			}
		}
	}
	return "", model{}, false
}

// passthrough는 네이티브 API 요청에 Prism의 인증·별칭·보안·한도·예산·기록 정책을 적용하고 공급사로 전달한다.
func (g *gateway) passthrough(w http.ResponseWriter, r *http.Request, spec nativeSpec) {
	start := time.Now()
	id := newRequestID()
	w.Header().Set("X-Request-ID", id)

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			spec.writeErr(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request_too_large", "요청은 10MB를 넘을 수 없습니다")
			return
		}
		spec.writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", "요청 본문을 읽지 못했습니다")
		return
	}

	req, err := parseNativeRequest(r, body, spec)
	if err != nil {
		spec.writeErr(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return
	}
	// 키에 prism-auto가 허용돼 있으면 Auto Router로 일원화하고(기존 고정 별칭도 무중단 라우팅),
	// 관리자가 prism-auto 없이 특정 별칭만 허용한 제한 키는 요청한 별칭을 그대로 검증해 403 중단을 막는다.
	runID := strings.TrimSpace(r.Header.Get("X-Prism-Run-Id"))
	if !validLabel(runID) || len(findSensitive(runID, "")) > 0 {
		runID = ""
	}
	entry := requestLog{
		ID:     id,
		Caller: callerFrom(r.Context()),
		Prism:  prismInfo{Task: req.Task, RunID: runID},
		Alias:  req.Alias,
		Stream: req.Stream,
	}
	record := func() {
		entry.LatencyMS = time.Since(start).Milliseconds()
		g.record(r.Context(), entry)
	}

	unpaid := g.findPayer(r.Context(), &entry)

	// 개인정보·API 키를 찾아 차단하거나 이름표로 가린다.
	masked, err := g.check(r.Context(), &chatRequest{AccountID: entry.Caller.AccountID, fields: req.Fields})
	if err != nil {
		var blocked errBlocked
		switch {
		case errors.As(err, &blocked):
			entry.PersonalInfo, entry.LoggedInfo, entry.Confidential = masked.Counts, masked.Logged, masked.Confidential
			g.training.note(masked, id, spec.source)
			entry.Status, entry.ErrorCode = http.StatusBadRequest, "personal_info_blocked"
			spec.writeErr(w, http.StatusBadRequest, "invalid_request_error", "personal_info_blocked", blocked.forTools())
		default:
			log.Printf("번호 검사 실패: id=%s: %v", id, err)
			entry.Status, entry.ErrorCode = http.StatusServiceUnavailable, "privacy_check_unavailable"
			spec.writeErr(w, http.StatusServiceUnavailable, "server_error", "privacy_check_unavailable", "개인정보를 검사하지 못해 요청을 보내지 않았습니다. 잠시 후 다시 시도하세요")
		}
		record()
		return
	}
	entry.PersonalInfo, entry.LoggedInfo, entry.Confidential = masked.Counts, masked.Logged, masked.Confidential
	g.training.note(masked, id, spec.source)
	if unpaid != nil {
		entry.Status, entry.ErrorCode = unpaid.status, unpaid.code
		spec.writeErr(w, unpaid.status, unpaid.kind, unpaid.code, unpaid.message)
		record()
		return
	}

	origAlias := req.Alias
	routeReq := chatRequest{Alias: req.Alias, fields: req.Fields}
	if spec.bridge != nil {
		if converted, convErr := spec.bridge.toChatRequest(req, model{}); convErr == nil {
			routeReq = converted
		}
	}
	entry.ExceptionIDs = masked.ExceptionIDs
	// 사내 AI로만 보내게 승인한 정보가 있으면 라우터를 거치지 않고 사내 AI로 보낸다
	internal := masked.InternalOnly
	resolvedAlias, routed, decision := req.Alias, false, routeDecision{}
	canUse := entry.Caller.canUse(req.Alias) || entry.Caller.canUse(autoAlias)
	if !internal {
		resolvedAlias, routed, decision = g.resolveNativeAlias(r.Context(), entry.Caller, req.Alias, routeReq)
		canUse = entry.Caller.canUse(resolvedAlias)
	}
	if routed {
		writeRouteHeaders(w, decision)
		if decision.HasScore {
			log.Printf("코딩 도구 라우터 판단: id=%s task=%s sent=%s current=%s current_score=%.4f learned=%q learned_score=%.4f",
				id, req.Task, decision.Alias, decision.Judged, decision.Score, decision.LearnedAlias, decision.LearnedScore)
		}
		entry.Requested, entry.Alias, entry.RouteReason, entry.Route = autoAlias, resolvedAlias, decision.Reason, &decision
	} else {
		entry.Alias = resolvedAlias
	}
	req.Alias = resolvedAlias

	if !canUse {
		entry.Status, entry.ErrorCode = http.StatusForbidden, "model_not_allowed"
		spec.writeErr(w, http.StatusForbidden, "invalid_request_error", "model_not_allowed", "이 Prism 키로는 쓸 수 없는 모델입니다: "+req.Alias)
		record()
		return
	}

	needNative := spec.requiresNative != nil && spec.requiresNative(req.Fields)

	var first model
	if internal {
		found, failed := g.findInternal(r.Context())
		if failed != nil {
			entry.Status, entry.ErrorCode = failed.status, failed.code
			spec.writeErr(w, failed.status, failed.kind, failed.code, failed.message)
			record()
			return
		}
		first, req.Alias, entry.Alias = found, internalAlias, internalAlias
		writeRouteHeaders(w, routeDecision{Alias: internalAlias, Reason: "security_exception"})
	} else {
		findCtx, cancelFind := context.WithTimeout(r.Context(), 3*time.Second)
		first, err = g.findModel(findCtx, req.Alias)
		cancelFind()
	}
	// 기존 고정 별칭을 prism-auto로 자동 라우팅했는데 라우팅 대상 모델이 미설정(예: 공급사 키 미등록)이면
	// 요청한 원래 별칭이 바로 사용 가능할 때 그 별칭으로 폴백한다.
	if routed && origAlias != autoAlias && entry.Caller.canUse(origAlias) {
		unusable := err != nil
		if !unusable {
			if _, _, connFail := g.connect(r.Context(), first); connFail != nil {
				unusable = true
			}
		}
		if unusable {
			origCtx, cancelOrig := context.WithTimeout(r.Context(), 3*time.Second)
			origModel, origErr := g.findModel(origCtx, origAlias)
			cancelOrig()
			if origErr == nil && (!needNative || spec.allowProvider(origModel.Provider)) {
				if _, _, origConnFail := g.connect(r.Context(), origModel); origConnFail == nil {
					first, err = origModel, nil
					req.Alias = origAlias
					entry.Alias, entry.Requested, entry.RouteReason, entry.Route = origAlias, "", "", nil
					w.Header().Del("X-Prism-Routed-Alias")
					w.Header().Del("X-Prism-Route-Difficulty")
					w.Header().Del("X-Prism-Route-Reason")
					w.Header().Del("X-Prism-Route-Score")
				}
			}
		}
	}
	// previous_response_id처럼 네이티브 공급사가 필수인 요청은 Auto Router가 비-네이티브 모델을 골라도
	// 브릿지로 넘기지 않고 사용 가능한 네이티브 별칭으로 우회한다.
	if needNative && routed && (err != nil || !spec.allowProvider(first.Provider)) {
		if candAlias, candModel, ok := g.findNativeAlias(r.Context(), entry.Caller, spec, origAlias, req.Alias); ok {
			first, err = candModel, nil
			req.Alias = candAlias
			entry.Alias, entry.RouteReason = candAlias, "native_required"
			w.Header().Set("X-Prism-Routed-Alias", candAlias)
			w.Header().Set("X-Prism-Route-Reason", "native_required")
		}
	}
	if errors.Is(err, errModelNotFound) {
		entry.Status, entry.ErrorCode = http.StatusNotFound, "model_not_found"
		spec.writeErr(w, http.StatusNotFound, "invalid_request_error", "model_not_found", "등록되지 않은 모델입니다: "+req.Alias)
		record()
		return
	}
	if err != nil {
		log.Printf("라우팅된 별칭 확인 실패: id=%s alias=%s: %v", id, req.Alias, err)
		entry.Status, entry.ErrorCode = http.StatusServiceUnavailable, "model_check_unavailable"
		spec.writeErr(w, http.StatusServiceUnavailable, "server_error", "model_check_unavailable", "지금은 모델을 확인할 수 없습니다. 잠시 후 다시 시도하세요")
		record()
		return
	}
	if !spec.allowProvider(first.Provider) {
		if spec.bridge == nil {
			entry.Status, entry.ErrorCode = http.StatusBadRequest, "unsupported_provider"
			spec.writeErr(w, http.StatusBadRequest, "invalid_request_error", "unsupported_provider", spec.providerMismatch)
			record()
			return
		}
		if needNative {
			msg := spec.providerMismatch
			if _, convErr := spec.bridge.toChatRequest(req, first); convErr != nil {
				msg = convErr.Error()
			}
			entry.Status, entry.ErrorCode = http.StatusBadRequest, "unsupported_parameter"
			spec.writeErr(w, http.StatusBadRequest, "invalid_request_error", "unsupported_parameter", msg)
			record()
			return
		}
	}

	if entry.Caller.Limits.hasCap() && spec.unpredictable != nil {
		if name := spec.unpredictable(req.Fields); name != "" {
			entry.Status, entry.ErrorCode = http.StatusBadRequest, "cost_not_predictable"
			spec.writeErr(w, http.StatusBadRequest, "invalid_request_error", "cost_not_predictable",
				"최대 비용을 미리 계산할 수 없는 항목이 있어, 예산이나 한도를 넘으면 차단하는 서비스에서는 쓸 수 없습니다: "+name)
			record()
			return
		}
	}

	g.runNative(&nativeConv{
		w:      w,
		r:      r,
		req:    req,
		masked: masked,
		entry:  &entry,
		start:  start,
		spec:   spec,
	}, first)
}

type nativeConv struct {
	w      http.ResponseWriter
	r      *http.Request
	req    nativeRequest
	masked *mask
	entry  *requestLog
	start  time.Time
	spec   nativeSpec

	opened bool
	quiet  bool
}

func (g *gateway) filterModels(models []model, allow func(string) bool) []model {
	out := make([]model, 0, len(models))
	for _, m := range models {
		if allow(m.Provider) {
			out = append(out, m)
		}
	}
	return out
}

func (g *gateway) runNative(c *nativeConv, first model) {
	ctx, cancel := context.WithTimeout(c.r.Context(), g.timeout)
	defer cancel()

	caller, entry := c.entry.Caller, c.entry
	var rate *ticket
	var held *hold
	var charged money
	tokens := int64(0)
	known := true
	defer func() {
		if held != nil {
			entry.Budget = &charged
		}
		entry.LatencyMS = time.Since(c.start).Milliseconds()
		saved := entry
		if c.quiet {
			saved = nil
		}
		if held != nil {
			g.budget.settle(c.r.Context(), held, charged, saved)
		} else if saved != nil {
			g.record(c.r.Context(), *saved)
		}
		if rate != nil {
			if !known {
				tokens = -1
			}
			g.limits.finish(c.r.Context(), rate, tokens)
		}
	}()

	needNative := c.spec.requiresNative != nil && c.spec.requiresNative(c.req.Fields)
	last := &failure{status: http.StatusServiceUnavailable, code: "no_provider_available", message: "지금은 이 모델에 답할 수 있는 LLM이 없습니다. 잠시 후 다시 시도하세요"}
	internal := c.masked.InternalOnly
	queue := []model{first} // 사내 AI로만 보낼 질문은 대체 모델이나 저비용 모델로 옮기지 않는다
	if !internal && (c.spec.allowFallback == nil || c.spec.allowFallback(c.req.Fields)) {
		routed := g.route(ctx, c.req.Alias, c.req.Task, first)
		if c.spec.bridge != nil && !needNative {
			queue = routed
		} else {
			queue = g.filterModels(routed, c.spec.allowProvider)
		}
	}
	cheaper := internal

	for len(queue) > 0 {
		m := queue[0]
		queue = queue[1:]
		p, key, failed := g.connect(ctx, m)
		if failed != nil {
			if entry.Attempts == 0 {
				last = failed
			}
			continue
		}

		if internal && !p.Local {
			log.Printf("사내 AI로만 보낼 질문을 외부로 보내지 않음: id=%s provider=%s", entry.ID, m.Provider)
			continue
		}
		useBridge := !c.spec.allowProvider(m.Provider)
		var out *http.Request
		var reqSize int
		if useBridge {
			if c.spec.bridge == nil {
				continue
			}
			chatReq, err := c.spec.bridge.toChatRequest(c.req, m)
			if err != nil {
				var reason errUnsupported
				switch {
				case !errors.As(err, &reason):
					log.Printf("브릿지 요청 변환 실패: id=%s: %v", entry.ID, err)
					last = &failure{status: http.StatusInternalServerError, code: "internal_error", message: "요청을 처리하지 못했습니다", quiet: true}
				case m.id() == first.id():
					c.fail(&failure{status: http.StatusBadRequest, kind: "invalid_request_error", code: "unsupported_parameter", message: reason.Error(), quiet: true})
					return
				}
				continue
			}
			out, reqSize, _, err = p.newRequest(m, chatReq, key)
			if err != nil {
				var reason errUnsupported
				switch {
				case !errors.As(err, &reason):
					log.Printf("브릿지 공급사 요청 만들기 실패: id=%s: %v", entry.ID, err)
					last = &failure{status: http.StatusInternalServerError, code: "internal_error", message: "요청을 처리하지 못했습니다", quiet: true}
				case m.id() == first.id():
					c.fail(&failure{status: http.StatusBadRequest, kind: "invalid_request_error", code: "unsupported_parameter", message: reason.Error(), quiet: true})
					return
				}
				continue
			}
		} else {
			outBody, err := marshalNativeBody(c.req.Fields, m.Name)
			if err != nil {
				log.Printf("네이티브 요청 직렬화 실패: id=%s: %v", entry.ID, err)
				last = &failure{status: http.StatusInternalServerError, code: "internal_error", message: "요청을 처리하지 못했습니다", quiet: true}
				continue
			}
			out, err = c.spec.buildRequest(c.r, p, m, key, outBody)
			if err != nil {
				log.Printf("네이티브 요청 만들기 실패: id=%s: %v", entry.ID, err)
				last = &failure{status: http.StatusInternalServerError, code: "internal_error", message: "요청을 처리하지 못했습니다", quiet: true}
				continue
			}
			reqSize = len(outBody)
		}

		most := m.Price.maxCostFor(reqSize, c.req.MaxTokens, 1)
		tried, retries := 0, len(g.retryWaits)
		if len(queue) > 0 {
			retries = min(retries, 1)
		}
		for {
			var err error
			if rate == nil {
				if rate, err = g.limits.take(ctx, caller, likelyTokensFor(reqSize, c.req.MaxTokens, 1)); err != nil {
					rate = nil
					c.fail(limitFailure(err))
					return
				}
			}
			if held == nil {
				held, err = g.budget.reserve(ctx, entry, most, caller.Limits.budgetCap(cheaper))
				if errors.Is(err, errOverBudget) && caller.Limits.OnLimit == onLimitDowngrade && !cheaper {
					cheaper = true
					findCtx, cancelFind := context.WithTimeout(ctx, 3*time.Second)
					low, findErr := g.findModel(findCtx, caller.Limits.LowCostAlias)
					cancelFind()
					if findErr == nil && ((c.spec.bridge != nil && !needNative) || c.spec.allowProvider(low.Provider)) {
						queue = []model{low}
						if c.spec.allowFallback == nil || c.spec.allowFallback(c.req.Fields) {
							routed := g.route(ctx, caller.Limits.LowCostAlias, c.req.Task, low)
							if c.spec.bridge != nil && !needNative {
								queue = routed
							} else {
								queue = g.filterModels(routed, c.spec.allowProvider)
							}
						}
						break
					}
					if findErr != nil {
						log.Printf("저비용 모델 확인 실패, 원래 모델을 씁니다: id=%s alias=%s: %v", entry.ID, caller.Limits.LowCostAlias, findErr)
					} else {
						log.Printf("저비용 모델 공급사 불일치(%s), 원래 모델을 씁니다: id=%s alias=%s", low.Provider, entry.ID, caller.Limits.LowCostAlias)
					}
					held, err = g.budget.reserve(ctx, entry, most, caller.Limits.budgetCap(true))
				}
			} else if more := charged + most - held.Amount; more > 0 {
				err = g.budget.extend(ctx, held, more, caller.Limits.budgetCap(true))
			}
			if err != nil {
				c.fail(limitFailure(err))
				return
			}

			entry.Model, entry.Usage = m, nil
			entry.Attempts++
			if useBridge {
				failed = g.tryBridged(ctx, c, p, m, out)
			} else {
				failed = g.tryNative(ctx, c, m, out)
			}
			switch {
			case entry.Usage != nil:
				charged += m.Price.cost(*entry.Usage)
				tokens += int64(entry.Usage.PromptTokens + entry.Usage.CompletionTokens)
			case failed == nil || failed.charged:
				charged += most
				known = false
			}
			if failed == nil {
				g.health.report(ctx, m, true)
				return
			}
			if c.r.Context().Err() != nil {
				c.gone()
				return
			}
			if failed.down {
				g.health.report(ctx, m, false)
			}
			last = failed
			if ctx.Err() != nil || failed.next == giveUp || c.opened {
				c.fail(last)
				return
			}
			if failed.next == tryOther || tried >= retries || g.health.percent(m.id()) == 0 {
				break
			}
			if !wait(ctx, failed.waitFor(g.retryWaits[tried])) {
				if c.r.Context().Err() != nil {
					c.gone()
				} else {
					c.fail(last)
				}
				return
			}
			tried++
		}
	}
	c.fail(last)
}

func marshalNativeBody(fields map[string]json.RawMessage, modelName string) ([]byte, error) {
	copyFields := make(map[string]json.RawMessage, len(fields))
	for k, v := range fields {
		copyFields[k] = v
	}
	delete(copyFields, "prism")
	copyFields["model"], _ = json.Marshal(modelName)
	return json.Marshal(copyFields)
}

func (g *gateway) tryNative(ctx context.Context, c *nativeConv, m model, out *http.Request) *failure {
	headerLimit := g.answerLimit
	if c.req.Stream {
		headerLimit = g.firstTokenLimit
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := time.AfterFunc(headerLimit, func() { cancel(errTooSlow) })
	defer timer.Stop()

	again := out.Clone(ctx)
	again.Body, _ = out.GetBody()
	resp, err := g.client.Do(again)
	if err != nil {
		return c.callFailure(ctx, m, err, false)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return c.providerFailure(m, resp)
	}
	if !c.req.Stream {
		return c.relayAnswer(ctx, m, resp.Body)
	}
	// 스트리밍 응답 헤더(200)를 받은 뒤에는 생각(thinking/reasoning) 구간을 감안해 유휴 한도를 answerLimit까지 두고,
	// 공급사에서 신호(ping·thinking·comment·delta 등)가 올 때마다 타이머를 다시 잰다.
	idleLimit := max(g.firstTokenLimit, g.answerLimit)
	touch := func() { timer.Reset(idleLimit) }
	touch()
	return c.relayStream(ctx, m, resp.Body, c.spec.newStreamHook(c.masked), touch)
}

func (g *gateway) tryBridged(ctx context.Context, c *nativeConv, p provider, m model, out *http.Request) *failure {
	headerLimit := g.answerLimit
	if c.req.Stream {
		headerLimit = g.firstTokenLimit
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := time.AfterFunc(headerLimit, func() { cancel(errTooSlow) })
	defer timer.Stop()

	again := out.Clone(ctx)
	again.Body, _ = out.GetBody()
	resp, err := g.client.Do(again)
	if err != nil {
		return c.callFailure(ctx, m, err, false)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return c.providerFailure(m, resp)
	}
	if !c.req.Stream {
		return c.relayBridgedAnswer(ctx, p, m, resp.Body)
	}
	idleLimit := max(g.firstTokenLimit, g.answerLimit)
	touch := func() { timer.Reset(idleLimit) }
	touch()
	return c.relayBridgedStream(ctx, m, resp.Body, p.newStreamTranslator(), newStreamRestorer(c.masked).next, c.spec.bridge.newStreamEmitter(c.req.Alias), touch)
}

func (c *nativeConv) relayBridgedAnswer(ctx context.Context, p provider, m model, body io.Reader) *failure {
	raw, err := io.ReadAll(io.LimitReader(body, maxResponseBytes))
	if err != nil {
		return c.callFailure(ctx, m, err, true)
	}
	openAIJSON, used, err := p.readAnswer(raw)
	c.entry.Usage = used
	if err == nil {
		openAIJSON, err = c.masked.restoreAnswer(openAIJSON)
	}
	var nativeJSON []byte
	if err == nil {
		nativeJSON, err = c.spec.bridge.fromChatAnswer(c.req.Alias, openAIJSON, used)
	}
	if err != nil {
		log.Printf("브릿지 답변 변환 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
		return &failure{status: http.StatusBadGateway, code: "provider_invalid_response", message: "LLM 공급사의 답변 형식이 올바르지 않습니다", next: tryOther, down: true, charged: true}
	}
	c.entry.Status = http.StatusOK
	c.w.Header().Set("Content-Type", "application/json")
	c.w.Write(nativeJSON)
	return nil
}

func (c *nativeConv) relayBridgedStream(
	ctx context.Context,
	m model,
	body io.Reader,
	translate, restore func([]byte) ([][]byte, error),
	emitter chatToNativeStream,
	touch func(),
) *failure {
	begun := false
	var early []sseEvent
	clientGone := &failure{code: "client_disconnected", charged: true}

	send := func(events []sseEvent) bool {
		for _, ev := range events {
			if !c.sendEvent(ev) {
				return false
			}
		}
		return true
	}

	dispatch := func(openAIPiece []byte) (done bool, failed *failure, err error) {
		out, hasContent, finished, errMsg, err := emitter.emit(openAIPiece)
		if err != nil {
			return false, nil, err
		}
		if errMsg != "" {
			return true, &failure{status: http.StatusBadGateway, code: "provider_error", message: errMsg, next: tryOther, down: true, charged: true}, nil
		}
		if hasContent && c.entry.FirstTokenMS == nil {
			ms := time.Since(c.start).Milliseconds()
			c.entry.FirstTokenMS = &ms
		}
		if !begun && !hasContent && !finished {
			early = append(early, out...)
			return false, nil, nil
		}
		if !begun {
			if ctx.Err() != nil {
				return true, c.callFailure(ctx, m, ctx.Err(), true), nil
			}
			begun = true
			if !c.open() || !send(early) {
				c.entry.Usage = emitter.usage()
				return true, clientGone, nil
			}
		}
		if !send(out) {
			c.entry.Usage = emitter.usage()
			return true, clientGone, nil
		}
		if finished {
			c.entry.Usage = emitter.usage()
			return true, nil, nil
		}
		return false, nil, nil
	}

	lines := bufio.NewScanner(body)
	lines.Buffer(make([]byte, 64<<10), 10<<20)
	for lines.Scan() {
		touch()
		data, ok := bytes.CutPrefix(lines.Bytes(), []byte("data:"))
		if !ok {
			continue
		}
		trimmed := bytes.TrimSpace(data)
		if len(trimmed) == 0 {
			continue
		}
		pieces, err := translate(trimmed)
		if err != nil {
			log.Printf("브릿지 스트림 파싱 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
			break
		}
		var failed *failure
		streamDone := false
		for _, piece := range pieces {
			var restored [][]byte
			if string(piece) == "[DONE]" {
				restored = [][]byte{piece}
			} else {
				restored, err = restore(piece)
				if err != nil {
					log.Printf("브릿지 스트림 복원 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
					break
				}
			}
			for _, rp := range restored {
				streamDone, failed, err = dispatch(rp)
				if err != nil {
					log.Printf("브릿지 스트림 변환 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
					break
				}
				if streamDone {
					return failed
				}
			}
			if err != nil {
				break
			}
		}
		if err != nil {
			break
		}
	}

	if ctx.Err() != nil {
		c.entry.Usage = emitter.usage()
		return c.callFailure(ctx, m, ctx.Err(), true)
	}
	c.entry.Usage = emitter.usage()
	log.Printf("브릿지 스트림 도중 끊김: id=%s provider=%s", c.entry.ID, m.Provider)
	return &failure{status: http.StatusBadGateway, code: "stream_interrupted", message: "답변이 도중에 끊겼습니다", next: tryOther, down: true, charged: true}
}

func (c *nativeConv) relayAnswer(ctx context.Context, m model, body io.Reader) *failure {
	answer, err := io.ReadAll(io.LimitReader(body, maxResponseBytes))
	if err != nil {
		return c.callFailure(ctx, m, err, true)
	}
	used, err := c.spec.parseAnswer(answer)
	if err != nil {
		log.Printf("네이티브 답변 형식 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
		return &failure{status: http.StatusBadGateway, code: "provider_invalid_response", message: "LLM 공급사의 답변 형식이 올바르지 않습니다", next: tryOther, down: true, charged: true}
	}
	c.entry.Usage = used
	restored, err := c.masked.restoreAnswer(answer)
	if err != nil {
		log.Printf("네이티브 답변 복원 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
		return &failure{status: http.StatusBadGateway, code: "provider_invalid_response", message: "LLM 공급사의 답변 형식이 올바르지 않습니다", next: tryOther, down: true, charged: true}
	}
	c.entry.Status = http.StatusOK
	c.w.Header().Set("Content-Type", "application/json")
	c.w.Write(restored)
	return nil
}

func (c *nativeConv) relayStream(ctx context.Context, m model, body io.Reader, hook nativeStreamHook, touch func()) *failure {
	begun := false
	var early []sseEvent
	clientGone := &failure{code: "client_disconnected", charged: true}

	send := func(events []sseEvent) bool {
		for _, ev := range events {
			if !c.sendEvent(ev) {
				return false
			}
		}
		return true
	}

	dispatch := func(ev sseEvent) (done bool, failed *failure, err error) {
		out, hasContent, finished, errMsg, err := hook.process(ev)
		if err != nil {
			return false, nil, err
		}
		if errMsg != "" {
			f := &failure{status: http.StatusBadGateway, code: "provider_error", message: errMsg, next: tryOther, down: true, charged: true}
			return true, f, nil
		}
		if hasContent && c.entry.FirstTokenMS == nil {
			ms := time.Since(c.start).Milliseconds()
			c.entry.FirstTokenMS = &ms
		}
		if !begun && !hasContent && !finished {
			// 실제 글자나 도구 호출이 나오기 전에는 c.open()을 열지 않아 ping·생각 중 오류 시에도 대체 모델로 넘어갈 수 있다.
			for _, item := range out {
				if item.Event != "ping" {
					early = append(early, item)
				}
			}
			return false, nil, nil
		}
		if !begun {
			if ctx.Err() != nil {
				return true, c.callFailure(ctx, m, ctx.Err(), true), nil
			}
			begun = true
			if !c.open() || !send(early) {
				c.entry.Usage = hook.usage()
				return true, clientGone, nil
			}
		}
		if !send(out) {
			c.entry.Usage = hook.usage()
			return true, clientGone, nil
		}
		if finished {
			c.entry.Usage = hook.usage()
			return true, nil, nil
		}
		return false, nil, nil
	}

	lines := bufio.NewScanner(body)
	lines.Buffer(make([]byte, 64<<10), 10<<20)
	var eventName string
	var dataBuf bytes.Buffer
	flushEvent := func() (done bool, failed *failure, err error) {
		if dataBuf.Len() == 0 {
			eventName = ""
			return false, nil, nil
		}
		ev := sseEvent{Event: eventName, Data: bytes.Clone(dataBuf.Bytes())}
		eventName = ""
		dataBuf.Reset()
		return dispatch(ev)
	}

	for lines.Scan() {
		touch() // 빈 줄·주석(: keep-alive)·ping·thinking 등 어떤 신호든 오면 유휴 타이머를 다시 잰다
		line := strings.TrimSuffix(lines.Text(), "\r")
		if line == "" {
			done, failed, err := flushEvent()
			if err != nil {
				log.Printf("네이티브 스트림 파싱 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
				break
			}
			if done {
				return failed
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, val, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		val = strings.TrimPrefix(val, " ")
		switch field {
		case "event":
			eventName = val
		case "data":
			if dataBuf.Len() > 0 {
				dataBuf.WriteByte('\n')
			}
			dataBuf.WriteString(val)
		}
	}
	if dataBuf.Len() > 0 {
		if done, failed, err := flushEvent(); err == nil && done {
			return failed
		}
	}

	if ctx.Err() != nil {
		c.entry.Usage = hook.usage()
		return c.callFailure(ctx, m, ctx.Err(), true)
	}
	c.entry.Usage = hook.usage()
	log.Printf("네이티브 스트림 도중 끊김: id=%s provider=%s", c.entry.ID, m.Provider)
	return &failure{status: http.StatusBadGateway, code: "stream_interrupted", message: "답변이 도중에 끊겼습니다", next: tryOther, down: true, charged: true}
}

func (c *nativeConv) open() bool {
	if c.opened {
		return true
	}
	c.opened = true
	c.entry.Status = http.StatusOK
	c.w.Header().Set("Content-Type", "text/event-stream")
	c.w.Header().Set("Cache-Control", "no-cache")
	c.w.WriteHeader(http.StatusOK)
	return true
}

func (c *nativeConv) sendEvent(ev sseEvent) bool {
	var err error
	if ev.Event != "" {
		_, err = fmt.Fprintf(c.w, "event: %s\ndata: %s\n\n", ev.Event, ev.Data)
	} else {
		_, err = fmt.Fprintf(c.w, "data: %s\n\n", ev.Data)
	}
	return err == nil && http.NewResponseController(c.w).Flush() == nil
}

func (c *nativeConv) providerFailure(m model, resp *http.Response) *failure {
	// 기존 conversation.providerFailure와 동일한 오류 분류 기준을 쓴다.
	tmp := &conversation{entry: c.entry}
	return tmp.providerFailure(m, resp)
}

func (c *nativeConv) callFailure(ctx context.Context, m model, err error, answered bool) *failure {
	if errors.Is(context.Cause(ctx), errTooSlow) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return &failure{status: http.StatusGatewayTimeout, code: "provider_timeout", message: "LLM 공급사가 제한 시간 안에 답하지 않았습니다", next: tryOther, down: true, charged: true}
	}
	if ctx.Err() == nil {
		log.Printf("LLM 호출 실패: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
	}
	var op *net.OpError
	connected := answered || !errors.As(err, &op) || op.Op != "dial"
	return &failure{status: http.StatusBadGateway, code: "provider_unreachable", message: "LLM 공급사에 연결할 수 없습니다", next: tryAgain, down: true, charged: connected}
}

func (c *nativeConv) fail(f *failure) {
	kind := f.kind
	if kind == "" {
		kind = "server_error"
	}
	c.entry.ErrorCode = f.code
	if c.opened {
		c.spec.writeStreamErr(c.w, kind, f.code, f.message)
	} else {
		c.entry.Status = f.status
		if f.retryAfter != "" {
			c.w.Header().Set("Retry-After", f.retryAfter)
		}
		c.spec.writeErr(c.w, f.status, kind, f.code, f.message)
	}
	c.quiet = f.quiet && c.entry.Attempts == 0
}

func (c *nativeConv) gone() {
	c.entry.ErrorCode = "client_disconnected"
	if !c.opened {
		c.entry.Status = statusClientGone
	}
}
