package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
)

const (
	kindConfidential = "기밀 질문"
	// confidentialLine을 넘으면 기밀로 센다. 모델을 시험할 때 정한 값이다
	confidentialLine = 0.7
	// 기록만 하는 검사라 답을 오래 붙잡지 않는다. 보통 0.1초 안에 끝난다
	confidentialTimeout = 2 * time.Second
)

// scoreQuestion은 질문이 회사 기밀인 정도를 0~1로 매긴다. 테스트에서는 가짜 함수를 넣는다.
type scoreQuestion func(ctx context.Context, text string) (float64, error)

// newQuestionScorer는 inference-api에 묻는다. 주소가 비어 있으면 nil이고, 점수를 매기지 않는다.
func newQuestionScorer(baseURL string) scoreQuestion {
	if baseURL == "" {
		return nil
	}
	client := &http.Client{Timeout: confidentialTimeout}
	return func(ctx context.Context, text string) (float64, error) {
		body, err := json.Marshal(object{"text": text})
		if err != nil {
			return 0, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(baseURL, "/")+"/confidential", bytes.NewReader(body))
		if err != nil {
			return 0, err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
			return 0, fmt.Errorf("inference-api 응답 %d", resp.StatusCode)
		}
		var answer struct{ Score *float64 }
		if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
			return 0, err
		}
		if answer.Score == nil || *answer.Score < 0 || *answer.Score > 1 {
			return 0, errors.New("inference-api의 답이 올바르지 않음")
		}
		return *answer.Score, nil
	}
}

// confidential은 질문의 기밀 점수다. 가드레일에 담지 않았거나 새 질문이 없으면 nil이다.
func (g guards) confidential(ctx context.Context, question string, score scoreQuestion) (*float64, error) {
	if score == nil || strings.TrimSpace(question) == "" || !g.hasConfidential() {
		return nil, nil
	}
	found, err := score(ctx, question)
	if err != nil {
		return nil, err
	}
	return &found, nil
}

// hasConfidential은 가드레일에 기밀 질문을 담았는지 알려 준다.
func (g guards) hasConfidential() bool {
	return slices.ContainsFunc(g, func(r rule) bool { return r.BuiltIn && r.Kind == kindConfidential })
}

// newQuestion은 직원이 방금 적은 질문이다. 지난 질문은 보낼 때 이미 검사했으므로 보지 않는다.
// 마지막이 도구의 결과나 AI의 답이면 빈 글이다.
func newQuestion(fields map[string]json.RawMessage) string {
	for _, name := range []string{"messages", "input"} { // input은 /v1/responses의 형식이다
		var text string
		if json.Unmarshal(fields[name], &text) == nil && text != "" {
			return text
		}
		var messages []struct {
			Role    string          `json:"role"`
			Content json.RawMessage `json:"content"`
		}
		if json.Unmarshal(fields[name], &messages) != nil || len(messages) == 0 {
			continue
		}
		if last := messages[len(messages)-1]; last.Role == "user" {
			return extractContentText(last.Content)
		}
	}
	return ""
}
