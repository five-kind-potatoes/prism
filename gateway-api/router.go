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
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	autoAlias            = "prism-auto"
	defaultFastAlias     = "prism-fast"
	defaultSmartAlias    = "prism-smart"
	defaultRouterTimeout = 200 * time.Millisecond
)

// routeDecision은 prism-auto 요청을 어느 별칭으로 보낼지 정한 결과다.
type routeDecision struct {
	Alias      string
	Difficulty string
	Reason     string
	Score      float64
	HasScore   bool

	Judged       string  // 라우터가 고른 별칭. 기록만 할 때는 실제로 보낸 Alias와 다를 수 있다
	LearnedAlias string  // 학습한 라우터가 고른 별칭. 참고용
	LearnedScore float64 // 높을수록 저비용 모델로 충분할 가능성이 크다

	// 아래는 라우팅 기록(route_logs)에 남기는 판단 근거다. 질문 내용은 담지 않는다
	Picked    string             // 라우터와 설정이 고른 별칭. 키의 권한이나 공급사 때문에 실제로 보낸 Alias와 다를 수 있다
	Threshold *float64           // 저비용으로 보낸 기준값. 점수가 이 값 이상이면 저비용이다
	Factors   map[string]float64 // 점수를 움직인 특징과 크기. 양수는 저비용 쪽이다
	Version   string             // 학습한 라우터의 버전
	Took      time.Duration      // 판단에 걸린 시간
}

// routeModel은 질문을 보고 저비용(prism-fast)과 고성능(prism-smart) 중 하나를 고른다.
type routeModel func(ctx context.Context, req chatRequest) routeDecision

type routeFeatures struct {
	CharLen      int  `json:"char_len"`
	LineCount    int  `json:"line_count"`
	HasCodeBlock bool `json:"has_code_block"`
	CodeLines    int  `json:"code_lines"`
	TurnCount    int  `json:"turn_count"`
	RefChars     int  `json:"ref_chars"`
	HasTools     bool `json:"has_tools"`
}

type routePayload struct {
	Query    string        `json:"query"`
	Features routeFeatures `json:"features"`
}

// chooseAlias는 prism-auto 요청의 실제 별칭을 정한다. 라우터가 없거나 고장 나면 안전하게 고성능 별칭을 쓴다.
func (g *gateway) chooseAlias(ctx context.Context, req chatRequest) routeDecision {
	if g.pickAlias == nil {
		return routeDecision{
			Alias:      defaultSmartAlias,
			Picked:     defaultSmartAlias,
			Difficulty: "hard",
			Reason:     "router_unconfigured",
		}
	}
	start := time.Now()
	decision := g.pickAlias(ctx, req)
	decision.Took = time.Since(start)
	if decision.Alias == "" {
		decision.Alias = defaultSmartAlias
		decision.Difficulty = "hard"
		if decision.Reason == "" {
			decision.Reason = "router_fallback"
		}
	}
	decision.Picked = decision.Alias
	return decision
}

// newHTTPRouterFromEnv는 환경 변수(ROUTER_URL 등)로 inference-api 호출 함수를 만든다.
func newHTTPRouterFromEnv() routeModel {
	baseURL := strings.TrimRight(strings.TrimSpace(os.Getenv("ROUTER_URL")), "/")
	smartAlias := strings.TrimSpace(os.Getenv("AUTO_SMART_ALIAS"))
	if smartAlias == "" {
		smartAlias = defaultSmartAlias
	}
	timeout := defaultRouterTimeout
	if raw := strings.TrimSpace(os.Getenv("ROUTER_TIMEOUT_MS")); raw != "" {
		if ms, err := strconv.Atoi(raw); err == nil && ms >= 20 && ms <= 5000 {
			timeout = time.Duration(ms) * time.Millisecond
		}
	}
	pick := newHTTPRouter(baseURL, smartAlias, timeout, &http.Client{Timeout: timeout + 100*time.Millisecond})
	// 값을 잘못 적어도 안전하도록 비어 있거나 false일 때만 라우터의 선택을 따른다
	if v := strings.TrimSpace(os.Getenv("ROUTER_RECORD_ONLY")); v != "" && !strings.EqualFold(v, "false") {
		log.Printf("라우터의 판단은 기록만 하고 prism-auto 요청은 모두 %s로 보냅니다", smartAlias)
		return recordOnly(pick, smartAlias)
	}
	if strings.EqualFold(strings.TrimSpace(os.Getenv("ROUTER_USE_LEARNED")), "true") {
		return useLearned(pick, smartAlias)
	}
	return pick
}

// useLearned는 학습한 라우터의 판단대로 보낸다. 도구를 쓰거나 긴 요청처럼 규칙으로 고성능에 보내는 것은 그대로 둔다.
// 학습한 라우터의 판단이 없으면 기존 라우터의 선택을 따른다.
func useLearned(next routeModel, smartAlias string) routeModel {
	return func(ctx context.Context, req chatRequest) routeDecision {
		d := next(ctx, req)
		if !d.HasScore || d.LearnedAlias == "" || d.LearnedAlias == autoAlias || !validLabel(d.LearnedAlias) {
			return d
		}
		switch d.Reason {
		case "tool_use", "complex_input", "empty_query":
			return d
		}
		d.Alias, d.Reason, d.Difficulty = d.LearnedAlias, "learned_router", "easy"
		if d.Alias == smartAlias {
			d.Difficulty = "hard"
		}
		return d
	}
}

// recordOnly는 라우터의 판단을 이유에만 남기고 항상 고성능 별칭으로 보낸다. 학습한 라우터의 판단이 있으면 그것을 남긴다.
func recordOnly(next routeModel, smartAlias string) routeModel {
	return func(ctx context.Context, req chatRequest) routeDecision {
		d := next(ctx, req)
		if !d.HasScore { // 라우터가 답하지 못했다. 이미 고성능 별칭이고 이유도 들어 있다
			return d
		}
		judged := d.LearnedAlias
		if judged == "" {
			judged = d.Judged
		}
		d.Alias, d.Reason = smartAlias, "record_only_fast"
		if judged == smartAlias {
			d.Reason = "record_only_smart"
		}
		return d
	}
}

func newHTTPRouter(baseURL, smartAlias string, timeout time.Duration, client *http.Client) routeModel {
	if smartAlias == "" {
		smartAlias = defaultSmartAlias
	}
	if baseURL == "" {
		return func(_ context.Context, _ chatRequest) routeDecision {
			return routeDecision{
				Alias:      smartAlias,
				Difficulty: "hard",
				Reason:     "router_unconfigured",
			}
		}
	}
	if client == nil {
		client = &http.Client{Timeout: timeout + 100*time.Millisecond}
	}
	endpoint := strings.TrimRight(baseURL, "/") + "/route"

	return func(ctx context.Context, req chatRequest) routeDecision {
		fallback := func(reason string) routeDecision {
			return routeDecision{
				Alias:      smartAlias,
				Difficulty: "hard",
				Reason:     reason,
			}
		}

		payload := extractRoutePayload(req)
		body, err := json.Marshal(payload)
		if err != nil {
			return fallback("router_fallback")
		}

		callCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()

		httpReq, err := http.NewRequestWithContext(callCtx, http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return fallback("router_fallback")
		}
		httpReq.Header.Set("Content-Type", "application/json")

		resp, err := client.Do(httpReq)
		if err != nil {
			log.Printf("라우터 호출 실패, 고성능 모델(%s)로 폴백합니다: %v", smartAlias, err)
			if errors.Is(err, context.DeadlineExceeded) {
				return fallback("router_timeout")
			}
			return fallback("router_fallback")
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusOK {
			log.Printf("라우터 오류 응답(status=%d), 고성능 모델(%s)로 폴백합니다", resp.StatusCode, smartAlias)
			return fallback("router_fallback")
		}

		raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<16))
		if err != nil {
			return fallback("router_fallback")
		}

		var parsed struct {
			Alias      string  `json:"alias"`
			Difficulty string  `json:"difficulty"`
			PFast      float64 `json:"p_fast"`
			Reason     string  `json:"reason"`

			LearnedAlias string             `json:"learned_alias"`
			LearnedScore float64            `json:"learned_score"`
			Threshold    *float64           `json:"learned_threshold"`
			Factors      map[string]float64 `json:"learned_factors"`
			Version      string             `json:"learned_version"`
		}
		if err := json.Unmarshal(raw, &parsed); err != nil || !validLabel(parsed.Alias) || parsed.Alias == "" {
			return fallback("router_fallback")
		}
		if parsed.Alias == autoAlias {
			return fallback("router_fallback")
		}

		return routeDecision{
			Alias:      parsed.Alias,
			Difficulty: parsed.Difficulty,
			Reason:     parsed.Reason,
			Score:      parsed.PFast,
			HasScore:   true,

			Judged:       parsed.Alias,
			LearnedAlias: parsed.LearnedAlias,
			LearnedScore: parsed.LearnedScore,
			Threshold:    parsed.Threshold,
			Factors:      parsed.Factors,
			Version:      parsed.Version,
		}
	}
}

// extractRoutePayload는 이미 개인정보 마스킹이 끝난 요청에서 최신 사용자 질문과 구조 피처를 꺼낸다.
func extractRoutePayload(req chatRequest) routePayload {
	var messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	_ = json.Unmarshal(req.fields["messages"], &messages)

	var lastUserText string
	turnCount := 0
	for _, msg := range messages {
		if msg.Role != "user" {
			continue
		}
		turnCount++
		if text := extractContentText(msg.Content); text != "" {
			lastUserText = text
		}
	}
	if turnCount == 0 {
		turnCount = 1
	}

	refChars := 0
	for _, ref := range req.Prism.References {
		refChars += utf8.RuneCountInString(ref.Text)
	}

	hasCode, codeLines := inspectCodeBlocks(lastUserText)
	lineCount := strings.Count(lastUserText, "\n") + 1
	if lastUserText == "" {
		lineCount = 1
	}

	return routePayload{
		Query: lastUserText,
		Features: routeFeatures{
			CharLen:      utf8.RuneCountInString(lastUserText),
			LineCount:    lineCount,
			HasCodeBlock: hasCode,
			CodeLines:    codeLines,
			TurnCount:    turnCount,
			RefChars:     refChars,
			HasTools:     !isNull(req.fields["tools"]),
		},
	}
}

func extractContentText(raw json.RawMessage) string {
	if isNull(raw) {
		return ""
	}
	var plain string
	if json.Unmarshal(raw, &plain) == nil {
		return plain
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) == nil {
		var buf strings.Builder
		for _, p := range parts {
			if p.Text == "" {
				continue
			}
			if buf.Len() > 0 {
				buf.WriteByte('\n')
			}
			buf.WriteString(p.Text)
		}
		return buf.String()
	}
	return ""
}

func inspectCodeBlocks(text string) (hasBlock bool, codeLines int) {
	if !strings.Contains(text, "```") {
		return false, 0
	}
	inFence := false
	for _, line := range strings.Split(text, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			inFence = !inFence
			continue
		}
		if inFence {
			codeLines++
		}
	}
	return true, codeLines
}

func writeRouteHeaders(w http.ResponseWriter, d routeDecision) {
	if d.Alias != "" {
		w.Header().Set("X-Prism-Routed-Alias", d.Alias)
	}
	if d.Difficulty != "" {
		w.Header().Set("X-Prism-Route-Difficulty", d.Difficulty)
	}
	if d.Reason != "" {
		w.Header().Set("X-Prism-Route-Reason", d.Reason)
	}
	if d.HasScore {
		w.Header().Set("X-Prism-Route-Score", fmt.Sprintf("%.4f", d.Score))
	}
}
