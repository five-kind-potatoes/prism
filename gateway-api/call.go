package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	firstTokenLimit = 30 * time.Second  // 스트리밍에서 첫 글자를 기다리는 시간
	answerLimit     = 120 * time.Second // 일반 답변이 완성되기를 기다리는 시간
	longestWait     = 2 * time.Second   // 공급사가 이보다 오래 기다리라고 하면 대체 API로 보낸다
)

// retryWaits는 재시도하기 전에 기다리는 시간이다. 개수가 재시도 횟수다.
// 대체 API가 남아 있으면 한 번만 재시도하고 넘긴다.
var retryWaits = []time.Duration{500 * time.Millisecond, time.Second}

var errTooSlow = errors.New("LLM 공급사가 제한 시간 안에 답하지 않음")

// next는 실패한 뒤에 할 일이다.
type next int

const (
	giveUp   next = iota // 바로 오류를 돌려준다
	tryAgain             // 같은 API로 재시도하고, 계속 실패하면 대체 API로 보낸다
	tryOther             // 바로 대체 API로 보낸다
)

// failure는 LLM 호출 한 번의 실패다. 더 보낼 곳이 없을 때만 서비스에 알린다.
type failure struct {
	status        int
	kind          string // 비어 있으면 server_error
	code, message string
	retryAfter    string // 서비스에 전달할 Retry-After

	next    next
	down    bool // 공급사 장애로 센다
	charged bool // 공급사가 요금을 청구했을 수 있다. 사용량을 모르므로 partialAnswer로 어림하거나 최대 비용을 쓴 것으로 본다
	quiet   bool // LLM을 부르기 전의 설정 문제라 기록하지 않는다
}

func (f *failure) Error() string { return f.code + ": " + f.message }

// conversation은 요청 하나를 처리하는 동안의 상태다. 재시도나 대체 API로 다시 보내도 이어진다.
type conversation struct {
	w      http.ResponseWriter
	r      *http.Request
	req    chatRequest
	masked *mask
	entry  *requestLog
	start  time.Time

	opened   bool // 스트리밍 답변을 보내기 시작했다. 이제 상태 코드를 바꿀 수 없다
	restarts bool // 다음 글자를 보내기 전에 재시작 신호를 보내야 한다
	quiet    bool // 기록하지 않는다

	reuse   *reuse        // 답변을 저장할 자리. 저장하면 안 되는 질문이면 nil
	partial partialAnswer // 지금 호출에서 받은 답변. 끊기면 이것으로 비용을 어림한다
}

// findFallbacks는 별칭과 업무에 정해 둔 대체 모델을 순서대로 찾는다.
type findFallbacks func(ctx context.Context, alias, task string) ([]model, error)

// route는 원래 모델과 대체 모델 중 지금 쓸 수 있는 것을 순서대로 고른다.
func (g *gateway) route(ctx context.Context, alias, task string, first model) []model {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	models := []model{first}
	fallbacks, err := g.findFallbacks(ctx, alias, task)
	if err != nil {
		log.Printf("대체 순서 확인 실패, 원래 모델만 씁니다: alias=%s: %v", alias, err)
	}
	for _, m := range fallbacks {
		if m.id() != first.id() {
			models = append(models, m)
		}
	}
	return g.health.order(models)
}

// answer는 답변을 받을 때까지 재시도하고 대체 API로 옮긴다. 예산은 호출하기 전에 빼고 끝난 뒤 정산한다.
func (g *gateway) answer(c *conversation, first model) {
	ctx, cancel := context.WithTimeout(c.r.Context(), g.timeout)
	defer cancel()

	caller, entry := c.entry.Caller, c.entry
	var rate *ticket
	var held *hold
	var charged money // 실패한 호출에 쓴 금액
	tokens := int64(0)
	known := true // 모든 호출의 사용량을 아는지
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

	last := &failure{status: http.StatusServiceUnavailable, code: "no_provider_available", message: "지금은 이 모델에 답할 수 있는 LLM이 없습니다. 잠시 후 다시 시도하세요"}
	internal := c.masked.InternalOnly
	queue := []model{first} // 사내 AI로만 보낼 질문은 대체 모델이나 저비용 모델로 옮기지 않는다
	if !internal {
		queue = g.route(ctx, c.req.Alias, c.req.Prism.Task, first)
	}
	cheaper := internal // 저비용 모델로 바꿨는지. 처음부터 true면 바꾸지 않는다

	for len(queue) > 0 {
		m := queue[0]
		queue = queue[1:]
		p, key, failed := g.connect(ctx, m)
		if failed != nil {
			if entry.Attempts == 0 { // 앞선 모델이 실패했다면 그 원인을 알리는 편이 낫다
				last = failed
			}
			continue
		}
		if internal && !p.Local {
			log.Printf("사내 AI로만 보낼 질문을 외부로 보내지 않음: id=%s provider=%s", entry.ID, m.Provider)
			continue
		}
		out, size, ignored, err := p.newRequest(m, c.req, key)
		if err != nil {
			var reason errUnsupported
			switch {
			case !errors.As(err, &reason):
				log.Printf("요청 만들기 실패: id=%s: %v", entry.ID, err)
				last = &failure{status: http.StatusInternalServerError, code: "internal_error", message: "요청을 처리하지 못했습니다", quiet: true}
			case m.id() == first.id():
				c.fail(&failure{status: http.StatusBadRequest, kind: "invalid_request_error", code: "unsupported_parameter", message: reason.Error(), quiet: true})
				return
			} // 대체 모델이 받지 못하는 항목이 있으면 그 모델만 건너뛴다
			continue
		}

		most := m.Price.maxCost(size, c.req)
		tried, retries := 0, len(g.retryWaits)
		if len(queue) > 0 {
			retries = min(retries, 1)
		}
		for {
			// 이미 쓴 금액과 이번 호출의 최대 비용만큼 예산에서 빼 두었는지 확인한다
			if rate == nil { // 분당 한도는 요청마다 한 번만 확인한다
				if rate, err = g.limits.take(ctx, caller, likelyTokens(size, c.req)); err != nil {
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
					if findErr == nil {
						first, queue = low, g.route(ctx, caller.Limits.LowCostAlias, c.req.Prism.Task, low)
						break
					}
					log.Printf("저비용 모델 확인 실패, 원래 모델을 씁니다: id=%s alias=%s: %v", entry.ID, caller.Limits.LowCostAlias, findErr)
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
			c.partial = newPartialAnswer(p, m, c.req)
			c.reuse.begin()
			entry.Attempts++
			c.w.Header().Del("X-Prism-Ignored-Params")
			if len(ignored) > 0 {
				c.w.Header().Set("X-Prism-Ignored-Params", strings.Join(ignored, ", "))
			}
			failed = g.try(ctx, c, p, m, out)
			switch {
			case entry.Usage != nil:
				charged += m.Price.cost(*entry.Usage)
				tokens += int64(entry.Usage.PromptTokens + entry.Usage.CompletionTokens)
			case failed == nil:
				charged += most
				known = false
			case failed.charged:
				charged += c.partial.cost(m.Price, size, most, time.Since(c.partial.start))
				known = false
			}
			if failed == nil {
				g.health.report(ctx, m, true)
				g.keepAnswer(c, m)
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
			if ctx.Err() != nil || failed.next == giveUp || c.opened && !c.req.Prism.Restart {
				c.fail(last)
				return
			}
			c.restarts = c.opened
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

// waitFor는 재시도하기 전에 기다릴 시간이다. 공급사가 알려준 시간이 있으면 따른다.
func (f *failure) waitFor(usual time.Duration) time.Duration {
	if seconds, err := strconv.Atoi(f.retryAfter); err == nil {
		return time.Duration(seconds) * time.Second
	}
	return usual
}

func wait(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}

// limitFailure는 한도 때문에 거부한 이유를 서비스에 알릴 오류로 바꾼다.
func limitFailure(err error) *failure {
	var fast errTooFast
	switch {
	case errors.As(err, &fast):
		who := map[string]string{"팀": "이 팀의 분당 한도를", "키": "이 Prism 키의 분당 한도를"}[fast.Who]
		if who == "" {
			who = "한도를 확인할 수 없는 동안 쓰는 임시 한도를"
		}
		return &failure{status: http.StatusTooManyRequests, kind: "rate_limit_error", code: "rate_limited", retryAfter: strconv.FormatInt(max(fast.Wait, 1), 10),
			message: who + " 넘었습니다. 잠시 후 다시 시도하세요"}
	case errors.Is(err, errTooManyEver):
		return &failure{status: http.StatusBadRequest, kind: "invalid_request_error", code: "request_exceeds_rate_limit",
			message: "요청 하나가 분당 토큰 한도보다 큽니다. 질문을 줄이거나 max_completion_tokens를 낮추세요"}
	case errors.Is(err, errOverBudget):
		return &failure{status: http.StatusPaymentRequired, kind: "invalid_request_error", code: "budget_exceeded",
			message: "이 팀의 이번 달 예산을 다 썼습니다. 관리자에게 예산을 늘려 달라고 요청하세요"}
	case errors.Is(err, errOverOrg):
		return &failure{status: http.StatusPaymentRequired, kind: "invalid_request_error", code: "org_budget_exceeded",
			message: "이 팀이 속한 위 조직의 이번 달 예산을 다 썼습니다. 관리자에게 예산을 늘려 달라고 요청하세요"}
	case errors.Is(err, errOverEmployee):
		return &failure{status: http.StatusPaymentRequired, kind: "invalid_request_error", code: "employee_limit_exceeded",
			message: "이번 달 개인 한도를 다 썼습니다. 관리자에게 한도를 늘려 달라고 요청하세요"}
	case errors.Is(err, errOverService):
		return &failure{status: http.StatusPaymentRequired, kind: "invalid_request_error", code: "service_limit_exceeded",
			message: "이 서비스의 이번 달 한도를 다 썼습니다. 관리자에게 한도를 늘려 달라고 요청하세요"}
	}
	return &failure{status: http.StatusServiceUnavailable, code: "limit_check_unavailable", message: "지금은 예산과 호출 한도를 확인할 수 없습니다. 잠시 후 다시 시도하세요"}
}

// connect는 모델의 공급사와 공급사 키를 찾는다.
func (g *gateway) connect(ctx context.Context, m model) (p provider, key string, failed *failure) {
	unavailable := func(code, message string) *failure {
		return &failure{status: http.StatusServiceUnavailable, code: code, message: message, quiet: true}
	}
	p, ok := g.providers[m.Provider]
	if !ok {
		return p, "", unavailable("provider_not_configured", "이 모델의 공급사가 아직 설정되지 않았습니다")
	}
	if !p.NeedsKey {
		return p, "", nil
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	key, err := g.findKey(ctx, m.Provider)
	if errors.Is(err, errNoProviderKey) {
		return p, "", unavailable("provider_not_configured", "이 모델의 공급사 키가 아직 등록되지 않았습니다")
	}
	if err != nil {
		log.Printf("공급사 키 확인 실패: provider=%s: %v", m.Provider, err)
		return p, "", unavailable("provider_key_unavailable", "지금은 공급사 키를 확인할 수 없습니다. 잠시 후 다시 시도하세요")
	}
	return p, key, nil
}

// try는 LLM을 한 번 호출하고, 성공하면 답변을 서비스에 전달한다.
func (g *gateway) try(ctx context.Context, c *conversation, p provider, m model, out *http.Request) *failure {
	limit := g.answerLimit
	if c.req.Stream {
		limit = g.firstTokenLimit
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	timer := time.AfterFunc(limit, func() { cancel(errTooSlow) })
	defer timer.Stop()

	again := out.Clone(ctx) // 재시도할 때 본문을 처음부터 다시 읽는다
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
		return c.relayAnswer(ctx, p, m, resp.Body)
	}
	return c.relayStream(ctx, m, resp.Body, p.newStreamTranslator(), newStreamRestorer(c.masked).next, timer.Stop)
}

// relayAnswer는 완성된 답변을 한 번에 전달한다.
func (c *conversation) relayAnswer(ctx context.Context, p provider, m model, body io.Reader) *failure {
	answer, err := io.ReadAll(io.LimitReader(body, maxResponseBytes))
	if err != nil {
		return c.callFailure(ctx, m, err, true)
	}
	answer, c.entry.Usage, err = p.readAnswer(answer)
	if err == nil {
		answer, err = c.masked.restoreAnswer(answer)
	}
	if err != nil {
		log.Printf("답변 형식 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
		return &failure{status: http.StatusBadGateway, code: "provider_invalid_response", message: "LLM 공급사의 답변 형식이 올바르지 않습니다", next: tryOther, down: true, charged: true}
	}
	c.reuse.seeAnswer(answer)
	c.entry.Status = http.StatusOK
	c.w.Header().Set("Content-Type", "application/json")
	c.w.Write(answer)
	return nil
}

// providerFailure는 LLM 공급사가 보낸 오류를 구분한다. 거부한 요청에는 요금이 붙지 않는다.
func (c *conversation) providerFailure(m model, resp *http.Response) *failure {
	// 오류 내용에는 질문이나 키 일부가 있을 수 있어 로그에는 번호만 남긴다
	log.Printf("LLM 공급사 오류: id=%s provider=%s status=%d", c.entry.ID, m.Provider, resp.StatusCode)

	f := &failure{status: resp.StatusCode, kind: "invalid_request_error", code: "provider_rejected_request", message: "LLM 공급사가 요청을 거부했습니다"}
	switch {
	case resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusRequestEntityTooLarge || resp.StatusCode == http.StatusUnprocessableEntity:
	case resp.StatusCode == http.StatusTooManyRequests:
		f.kind, f.code, f.next = "rate_limit_error", "provider_rate_limited", tryOther
		f.retryAfter = resp.Header.Get("Retry-After")
		if seconds, err := strconv.Atoi(f.retryAfter); err == nil && seconds >= 0 && time.Duration(seconds)*time.Second <= longestWait {
			f.next = tryAgain
		}
	default:
		// 401 등은 Prism의 설정 문제다. 그대로 보내면 서비스가 자기 키가 틀렸다고 오해한다
		f = &failure{status: http.StatusBadGateway, code: "provider_error", message: "LLM 공급사에서 오류가 발생했습니다", next: tryOther, down: true}
		if resp.StatusCode >= 500 {
			f.next = tryAgain
		}
		return f
	}

	// 서비스가 고칠 수 있는 오류는 공급사의 설명만 옮겨 담는다. 모양과 코드는 공급사와 관계없이 같다
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if isProviderOutOfCredit(resp.StatusCode, body) {
		return &failure{status: http.StatusBadGateway, code: "provider_error", message: "LLM 공급사에서 오류가 발생했습니다", next: tryOther, down: true}
	}
	var parsed struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &parsed) == nil && parsed.Error.Message != "" {
		f.message = parsed.Error.Message
	}
	return f
}

// callFailure는 LLM과 통신하다 실패한 원인을 구분한다. answered는 공급사가 답변을 시작했다는 뜻이다.
func (c *conversation) callFailure(ctx context.Context, m model, err error, answered bool) *failure {
	if errors.Is(context.Cause(ctx), errTooSlow) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		// 재시도하면 기다리는 시간이 몇 배로 늘어나므로 바로 대체 API로 보낸다
		return &failure{status: http.StatusGatewayTimeout, code: "provider_timeout", message: "LLM 공급사가 제한 시간 안에 답하지 않았습니다", next: tryOther, down: true, charged: true}
	}
	if ctx.Err() == nil {
		log.Printf("LLM 호출 실패: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
	}
	var op *net.OpError
	connected := answered || !errors.As(err, &op) || op.Op != "dial"
	return &failure{status: http.StatusBadGateway, code: "provider_unreachable", message: "LLM 공급사에 연결할 수 없습니다", next: tryAgain, down: true, charged: connected}
}

// fail은 더 보낼 곳이 없을 때 서비스에 오류를 알린다.
func (c *conversation) fail(f *failure) {
	kind := f.kind
	if kind == "" {
		kind = "server_error"
	}
	c.entry.ErrorCode = f.code
	if c.opened { // 이미 200을 보냈으므로 오류를 조각으로 알린다
		data, _ := json.Marshal(errorBody(kind, f.code, f.message))
		c.send(data)
	} else {
		c.entry.Status = f.status
		if f.retryAfter != "" {
			c.w.Header().Set("Retry-After", f.retryAfter)
		}
		writeError(c.w, f.status, kind, f.code, f.message)
	}
	c.quiet = f.quiet && c.entry.Attempts == 0
}

// gone은 서비스가 답변을 다 받기 전에 연결을 끊은 경우다.
func (c *conversation) gone() {
	c.entry.ErrorCode = "client_disconnected"
	if !c.opened {
		c.entry.Status = statusClientGone
	}
}
