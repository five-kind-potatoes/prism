package main

import (
	"encoding/json"
	"math"
	"slices"
)

// defaultMaxTokens는 서비스가 답변 길이 상한을 보내지 않았을 때 쓴다.
// 상한이 없으면 최대 비용을 계산할 수 없어 모든 요청에 적용한다.
// 짧을수록 먼저 잡는 예산과 분당 토큰이 줄지만, 너무 짧으면 답변이 잘린다.
const defaultMaxTokens = 8_000

// toolMaxTokens는 개발 도구(/v1/responses, /v1/messages)가 상한을 보내지 않았을 때 쓴다.
// OpenAI로 그대로 보낼 때는 이 상한을 덧붙이지 않아 답변이 더 길 수 있으므로, 일반 채팅보다 넉넉하게 잡는다.
const toolMaxTokens = 16_000

// hiddenTokens는 공급사가 요청에 덧붙이는 토큰의 여유분이다. 역할 표시나 도구 사용 안내 등이다.
const hiddenTokens = 1_000

// maxCost는 이 요청에 나올 수 있는 가장 큰 비용이다. 예산에서 이만큼 먼저 뺀다.
// 토큰 하나는 1바이트보다 작지 않으므로, 입력 토큰은 보내는 본문의 바이트 수를 넘지 않는다고 본다.
func (p price) maxCost(bodyBytes int, req chatRequest) money {
	return p.maxCostFor(bodyBytes, req.MaxTokens, req.Answers)
}

func (p price) maxCostFor(bodyBytes, maxTokens, answers int) money {
	inputTokens := bodyBytes + hiddenTokens
	input := float64(inputTokens) * max(p.Input, p.CachedInput, p.CacheWrite)
	output := float64(maxTokens) * float64(answers) * p.Output
	if p.LongOver > 0 && inputTokens > p.LongOver {
		input *= max(p.LongInput, 1)
		output *= max(p.LongOutput, 1)
	}
	return money(math.Ceil((input + output) * float64(dollar) / 1_000_000))
}

// likelyTokens는 분당 토큰 한도에서 먼저 뺄 양이다. 속도는 비용만큼 엄격할 필요가 없어
// 입력을 바이트 수의 절반으로 본다. 답변이 끝나면 실제 사용량으로 바꾼다.
func likelyTokens(bodyBytes int, req chatRequest) int64 {
	return likelyTokensFor(bodyBytes, req.MaxTokens, req.Answers)
}

func likelyTokensFor(bodyBytes, maxTokens, answers int) int64 {
	return int64(bodyBytes/2) + int64(maxTokens)*int64(answers)
}

// unpredictable은 최대 비용을 미리 계산할 수 없게 하는 항목의 이름이다. 없으면 빈 글자다.
// 이미지나 음성의 토큰 수는 글의 길이로 알 수 없고, 웹 검색 등에는 요금이 따로 붙는다.
func (req chatRequest) unpredictable() string {
	for _, name := range []string{"web_search_options", "audio", "prediction"} {
		if !isNull(req.fields[name]) {
			return name
		}
	}
	var modalities []string
	if raw := req.fields["modalities"]; !isNull(raw) && (json.Unmarshal(raw, &modalities) != nil || slices.ContainsFunc(modalities, func(m string) bool { return m != "text" })) {
		return "modalities"
	}
	var tier string // priority 등은 요금표와 요금이 다르다
	if raw := req.fields["service_tier"]; !isNull(raw) && (json.Unmarshal(raw, &tier) != nil || !slices.Contains([]string{"auto", "default", "flex"}, tier)) {
		return "service_tier"
	}
	var tools []struct{ Type string }
	if raw := req.fields["tools"]; !isNull(raw) {
		if json.Unmarshal(raw, &tools) != nil {
			return "tools"
		}
		for _, tool := range tools {
			if tool.Type != "function" && tool.Type != "custom" {
				return "tools의 " + tool.Type
			}
		}
	}
	var messages []struct{ Content, Audio json.RawMessage }
	if json.Unmarshal(req.fields["messages"], &messages) != nil {
		return "messages"
	}
	for _, message := range messages {
		if !isNull(message.Audio) {
			return "audio"
		}
		var text string
		if isNull(message.Content) || json.Unmarshal(message.Content, &text) == nil {
			continue
		}
		var parts []struct{ Type string }
		if json.Unmarshal(message.Content, &parts) != nil {
			return "content"
		}
		for _, part := range parts {
			if part.Type != "text" && part.Type != "refusal" {
				return "content의 " + part.Type
			}
		}
	}
	return ""
}
