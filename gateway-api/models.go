package main

import (
	"context"
	"errors"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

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

var errModelNotFound = errors.New("등록되지 않은 별칭")

// findModel은 별칭으로 실제 모델을 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type findModel func(ctx context.Context, alias string) (model, error)

// findModelInDB는 요청마다 DB에서 찾는다. 그래서 별칭을 바꾸면 다음 요청부터 적용된다.
func findModelInDB(db *pgxpool.Pool) findModel {
	return func(ctx context.Context, alias string) (model, error) {
		var m model
		p := &m.Price
		err := db.QueryRow(ctx, `
			SELECT m.provider, m.name,
			       m.input_price::float8, m.cached_price::float8, m.cache_write_price::float8, m.output_price::float8,
			       COALESCE(m.long_over, 0), m.long_input_rate::float8, m.long_output_rate::float8
			FROM model_aliases a
			JOIN models m ON m.id = a.model_id
			WHERE a.alias = $1`, alias,
		).Scan(&m.Provider, &m.Name, &p.Input, &p.CachedInput, &p.CacheWrite, &p.Output, &p.LongOver, &p.LongInput, &p.LongOutput)
		if errors.Is(err, pgx.ErrNoRows) {
			return model{}, errModelNotFound
		}
		return m, err
	}
}

// usage는 LLM 공급사가 알려준 토큰 사용량이다.
type usage struct {
	PromptTokens        int `json:"prompt_tokens"`
	CompletionTokens    int `json:"completion_tokens"`
	TotalTokens         int `json:"total_tokens"`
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
