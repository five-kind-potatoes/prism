package main

import "strconv"

// model은 서비스가 부르는 별칭이 실제로 어떤 모델인지와 그 요금을 담는다.
type model struct {
	Provider string
	Name     string
	Price    price
}

// price는 토큰 100만 개당 달러다.
type price struct {
	Input, CachedInput, CacheWrite, Output float64

	// 입력이 LongOver 토큰을 넘으면 요청 전체에 배수를 곱한다. 0이면 적용하지 않는다
	LongOver              int
	LongInput, LongOutput float64
}

// models는 서비스가 쓸 수 있는 별칭이다. 2단계에서 DB로 옮겨 콘솔에서 바꿀 수 있게 한다.
var models = map[string]model{
	// 가짜 LLM. 요금은 비용 계산을 확인하기 위해 지어낸 값이다
	"prism-fake": {Provider: "fake", Name: "fake-model", Price: price{Input: 1, CachedInput: 1, CacheWrite: 1, Output: 2}},

	// 요금 출처: https://developers.openai.com/api/docs/models/gpt-6-luna (2026-12-28 확인)
	"prism-fast": {Provider: "openai", Name: "gpt-6-luna", Price: price{
		Input: 0.10, CachedInput: 0.01, CacheWrite: 0.125, Output: 0.50,
		LongOver: 272_000, LongInput: 2, LongOutput: 1.5,
	}},
}

// usage는 LLM 공급사가 알려준 토큰 사용량이다.
type usage struct {
	PromptTokens        int `json:"prompt_tokens"`
	CompletionTokens    int `json:"completion_tokens"`
	PromptTokensDetails struct {
		CachedTokens     int `json:"cached_tokens"`
		CacheWriteTokens int `json:"cache_write_tokens"`
	} `json:"prompt_tokens_details"`
}

// cost는 비용을 DB에 저장할 소수점 8자리 문자열로 계산한다.
func (p price) cost(u usage) string {
	cached, written := u.PromptTokensDetails.CachedTokens, u.PromptTokensDetails.CacheWriteTokens
	input := float64(u.PromptTokens-cached-written)*p.Input + float64(cached)*p.CachedInput + float64(written)*p.CacheWrite
	output := float64(u.CompletionTokens) * p.Output
	if p.LongOver > 0 && u.PromptTokens > p.LongOver {
		input *= p.LongInput
		output *= p.LongOutput
	}
	return strconv.FormatFloat((input+output)/1_000_000, 'f', 8, 64)
}
