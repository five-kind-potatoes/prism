package main

import (
	"context"
	"crypto/cipher"
	"errors"
	"io"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	maxRequestBytes  = 10 << 20 // 10MB
	maxResponseBytes = 50 << 20 // 50MB
	statusClientGone = 499      // 서비스가 답변을 다 받기 전에 연결을 끊음
)

// gateway는 질문을 LLM에 전달하는 데 필요한 것을 모아 둔다.
type gateway struct {
	providers      map[string]provider // 설정된 공급사만 들어 있다
	client         *http.Client
	findModel      findModel
	listAliasInfos listAliasInfos
	findFallbacks  findFallbacks
	findKey        findProviderKey
	check          checkNumbers
	pickAlias      routeModel // prism-auto 요청의 난이도 라우터
	limits         limiter
	budget         budget
	findEmployee   findEmployee
	policyAliases  findPolicyAliases // 정책에서 허용한 별칭. 없으면 정책을 보지 않는다
	health         *health
	save           saveLog
	store          *shared     // 저장한 답변을 두는 Redis. 없으면 답변을 다시 쓰지 않는다
	box            cipher.AEAD // 저장한 답변을 암호화한다. 없으면 답변을 다시 쓰지 않는다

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
	if req.Prism.RunID == "" {
		if headerRun := strings.TrimSpace(r.Header.Get("X-Prism-Run-Id")); headerRun != "" && validLabel(headerRun) && len(findSensitive(headerRun, "")) == 0 {
			req.Prism.RunID = headerRun
		}
	}

	// 2. 일반 별칭은 먼저 DB에서 확인한다. prism-auto는 개인정보 마스킹 뒤에 라우터가 실제 별칭을 고른다
	var m model
	if req.Alias != autoAlias {
		findCtx, cancelFind := context.WithTimeout(r.Context(), 3*time.Second)
		m, err = g.findModel(findCtx, req.Alias)
		cancelFind()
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
	}

	// 여기부터는 거부한 요청도 필요하면 기록한다. 실제 모델은 LLM을 호출할 때 채운다
	entry := requestLog{ID: id, Caller: callerFrom(r.Context()), Prism: req.Prism, Alias: req.Alias, Stream: req.Stream}
	record := func() {
		entry.LatencyMS = time.Since(start).Milliseconds()
		g.record(r.Context(), entry)
	}

	// 돈을 낼 팀을 먼저 찾아, 막은 요청도 그 팀의 기록에 남긴다. 실패는 번호 검사를 통과한 뒤에 알린다
	unpaid := g.findPayer(r.Context(), &entry)
	if unpaid == nil {
		unpaid = g.applyPolicy(r.Context(), &entry.Caller, "")
	}

	// 2-1. 긴 대화를 줄이는 서비스면 오래된 앞부분을 뺀다. 보내지 않을 글은 검사하지 않아도 된다
	if raw, dropped := trimTurns(req.fields["messages"], entry.Caller.Saving.KeepTurns); dropped > 0 {
		req.fields["messages"], entry.TrimmedTurns = raw, dropped
		w.Header().Set("X-Prism-Trimmed-Turns", strconv.Itoa(dropped))
	}

	// 3. 저장된 가드레일로 검사해 차단하거나 이름표로 바꾼다. 확인하지 못하면 보내지 않는다
	req.AccountID, req.TeamID = entry.Caller.AccountID, entry.Caller.TeamID
	masked, err := g.check(r.Context(), &req)
	if err != nil {
		var blocked errBlocked
		switch {
		case errors.Is(err, errNumberInLabel): // 기록하면 번호가 DB에 남으므로 기록하지 않는다
			writeError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
			return
		case errors.As(err, &blocked):
			entry.PersonalInfo, entry.LoggedInfo, entry.Confidential = masked.Counts, masked.Logged, masked.Confidential
			entry.reject(w, http.StatusBadRequest, "personal_info_blocked", blocked.Error())
		default:
			log.Printf("번호 검사 실패: id=%s: %v", id, err)
			entry.Prism = prismInfo{} // 검사하지 못한 글은 기록하지 않는다
			entry.fail(w, http.StatusServiceUnavailable, "privacy_check_unavailable", "개인정보를 검사하지 못해 요청을 보내지 않았습니다. 잠시 후 다시 시도하세요")
		}
		record()
		return
	}
	entry.PersonalInfo, entry.LoggedInfo, entry.Confidential = masked.Counts, masked.Logged, masked.Confidential
	if unpaid != nil {
		entry.Status, entry.ErrorCode = unpaid.status, unpaid.code
		writeError(w, unpaid.status, unpaid.kind, unpaid.code, unpaid.message)
		record()
		return
	}

	entry.ExceptionIDs = masked.ExceptionIDs

	// 3-1. 사내 AI로만 보내게 승인한 정보가 있으면 부른 모델 대신 사내 AI로 보낸다. 부른 모델을 쓸 수 있는 키인지는 먼저 본다
	canUse := entry.Caller.canUse(req.Alias)
	if masked.InternalOnly && canUse {
		internal, failed := g.findInternal(r.Context())
		if failed != nil {
			entry.fail(w, failed.status, failed.code, failed.message)
			record()
			return
		}
		m, req.Alias, entry.Alias = internal, internalAlias, internalAlias
		writeRouteHeaders(w, routeDecision{Alias: internalAlias, Reason: "security_exception"})
	}

	// 3-2. prism-auto 요청은 마스킹된 질문을 보고 난이도에 따라 prism-fast / prism-smart를 고른다
	if req.Alias == autoAlias {
		if !entry.Caller.canUse(autoAlias) {
			entry.reject(w, http.StatusForbidden, "model_not_allowed", entry.Caller.refusal(autoAlias))
			record()
			return
		}
		decision := g.chooseAllowed(r.Context(), entry.Caller, req)
		writeRouteHeaders(w, decision)
		if decision.HasScore { // 두 라우터를 비교하기 위한 기록. 질문 내용은 남기지 않는다
			log.Printf("라우터 판단: id=%s sent=%s current=%s current_score=%.4f learned=%q learned_score=%.4f",
				id, decision.Alias, decision.Judged, decision.Score, decision.LearnedAlias, decision.LearnedScore)
		}
		req.Alias = decision.Alias
		entry.Requested, entry.Alias, entry.RouteReason, entry.Route = autoAlias, decision.Alias, decision.Reason, &decision
		canUse = entry.Caller.canUse(req.Alias)

		findCtx, cancelFind := context.WithTimeout(r.Context(), 3*time.Second)
		m, err = g.findModel(findCtx, decision.Alias)
		cancelFind()
		if errors.Is(err, errModelNotFound) {
			entry.reject(w, http.StatusNotFound, "model_not_found", "등록되지 않은 모델입니다: "+decision.Alias)
			record()
			return
		}
		if err != nil {
			log.Printf("라우팅된 별칭 확인 실패: id=%s alias=%s: %v", id, decision.Alias, err)
			entry.fail(w, http.StatusServiceUnavailable, "model_check_unavailable", "지금은 모델을 확인할 수 없습니다. 잠시 후 다시 시도하세요")
			record()
			return
		}
	}

	// 4. 이 키로 쓸 수 있는 모델인지, 최대 비용을 계산할 수 있는지 확인한다
	if !canUse {
		entry.reject(w, http.StatusForbidden, "model_not_allowed", entry.Caller.refusal(req.Alias))
		record()
		return
	}
	if entry.Caller.Limits.hasCap() {
		if name := req.unpredictable(); name != "" {
			entry.reject(w, http.StatusBadRequest, "cost_not_predictable", "최대 비용을 미리 계산할 수 없는 항목이 있어, 예산이나 한도를 넘으면 차단하는 서비스에서는 쓸 수 없습니다: "+name)
			record()
			return
		}
	}

	// 챗봇이 "전화번호 1건 가림"처럼 알릴 수 있게 종류와 건수만 보낸다
	if found := masked.inLast(req.fields["messages"]); found != "" {
		w.Header().Set("X-Prism-Masked", found)
	}

	// 4-1. 같은 질문에 저장해 둔 답변이 있으면 LLM을 부르지 않고 그 답변을 보낸다. 돈이 들지 않으므로 예산을 다 쓴 팀에도 보낸다
	c := &conversation{w: w, r: r, req: req, masked: masked, entry: &entry, start: start}
	c.reuse = g.reuseFor(c, m)
	if g.answerAgain(c, m) {
		record()
		return
	}
	c.req.repeats = promptSeen(r.Context(), g.store, m, req.fields)

	// 5. 예산에서 최대 비용을 빼고 LLM을 호출한다. 실패하면 재시도하거나 대체 API로 보내고, 끝나면 정산하고 기록한다
	g.answer(c, m)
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
