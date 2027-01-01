package main

import (
	"context"
	"encoding/json"
	"log"
	"maps"
	"slices"
	"strings"
	"unicode"
)

// checkFields는 도구에 보낼 값이나 도구의 결과를 채팅 질문과 같은 가드레일로 검사한다.
// 이름과 주소는 inference-api의 모델이 찾는다. 모델이 답하지 않으면 오류를 돌려줘 내용이 나가지 않게 한다.
func (m *mcpGateway) checkFields(ctx context.Context, fields map[string]json.RawMessage, rules guards) (*mask, error) {
	g, err := rules.withPeople(ctx, fields, m.ask)
	if err != nil {
		log.Printf("MCP 개인정보 검사 실패: %v", err)
		return newMask(rules), err
	}
	return maskFields(fields, g)
}

// startScore는 기밀 점수를 뒤에서 매긴다. 기록만 하는 점수라 도구 호출은 기다리지 않는다.
// 매길 필요가 없으면 nil이고, 매기지 못하면 채널에 nil이 온다.
func (m *mcpGateway) startScore(ctx context.Context, rules guards, text string) <-chan *float64 {
	if m.score == nil || !rules.hasConfidential() || !strings.ContainsFunc(text, unicode.IsLetter) {
		return nil
	}
	done := make(chan *float64, 1)
	go func() {
		// 답을 먼저 보내면 요청이 끝나지만 점수는 마저 매긴다
		score, err := rules.confidential(context.WithoutCancel(ctx), text, m.score)
		if err != nil {
			log.Printf("MCP 기밀 점수를 매기지 못함: %v", err)
		}
		done <- score
	}()
	return done
}

// addScores는 점수를 기다려 높은 것을 기록에 적는다. 입력과 결과가 모두 기밀이어도 한 건으로 센다.
func (e *mcpCallLog) addScores(scores []<-chan *float64) {
	for _, done := range scores {
		if score := <-done; score != nil && (e.Confidential == nil || *score > *e.Confidential) {
			e.Confidential = score
		}
	}
	if e.Confidential != nil && *e.Confidential > confidentialLine {
		mergeCounts(&e.LoggedInfo, map[string]int{kindConfidential: 1})
	}
}

// valuesText는 JSON에서 항목 이름을 빼고 값으로 든 글만 줄로 이어 붙인다.
func valuesText(raw json.RawMessage) string {
	var value any
	if json.Unmarshal(raw, &value) != nil {
		return ""
	}
	var texts []string
	var collect func(any)
	collect = func(v any) {
		switch v := v.(type) {
		case string:
			texts = append(texts, v)
		case []any:
			for _, item := range v {
				collect(item)
			}
		case map[string]any:
			for _, key := range slices.Sorted(maps.Keys(v)) {
				collect(v[key])
			}
		}
	}
	collect(value)
	return strings.Join(texts, "\n")
}

// resultText는 도구가 돌려준 글이다. 그림 같은 파일은 빼고, 글이 없으면 structuredContent의 값을 쓴다.
func resultText(res mcpCallResult) string {
	var texts []string
	for _, raw := range res.Content {
		var part struct {
			Text     string `json:"text"`
			Resource struct {
				Text string `json:"text"` // GitHub의 파일 내용처럼 붙여 온 글
			} `json:"resource"`
		}
		if json.Unmarshal(raw, &part) != nil {
			continue
		}
		for _, text := range []string{part.Text, part.Resource.Text} {
			if text != "" {
				texts = append(texts, text)
			}
		}
	}
	if len(texts) == 0 {
		return valuesText(res.StructuredContent)
	}
	return strings.Join(texts, "\n")
}
