package main

import (
	"context"
	"errors"
	"fmt"
	"math"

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

var errModelNotFound = errors.New("등록되지 않았거나 꺼진 모델의 별칭")

// findModel은 별칭으로 실제 모델을 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type findModel func(ctx context.Context, alias string) (model, error)

const modelColumns = `m.provider, m.name,
	m.input_price::float8, m.cached_price::float8, m.cache_write_price::float8, m.output_price::float8,
	COALESCE(m.long_over, 0), m.long_input_rate::float8, m.long_output_rate::float8`

func scanModel(row pgx.Row) (m model, err error) {
	p := &m.Price
	err = row.Scan(&m.Provider, &m.Name, &p.Input, &p.CachedInput, &p.CacheWrite, &p.Output, &p.LongOver, &p.LongInput, &p.LongOutput)
	return m, err
}

// findModelInDB는 요청마다 DB에서 찾는다. 그래서 별칭을 바꾸면 다음 요청부터 적용된다.
func findModelInDB(db *pgxpool.Pool) findModel {
	return func(ctx context.Context, alias string) (model, error) {
		m, err := scanModel(db.QueryRow(ctx, `
			SELECT `+modelColumns+`
			FROM model_aliases a
			JOIN models m ON m.id = a.model_id
			WHERE a.alias = $1 AND m.is_enabled`, alias))
		if errors.Is(err, pgx.ErrNoRows) {
			return model{}, errModelNotFound
		}
		return m, err
	}
}

// findFallbacksInDB는 업무에 정한 순서가 있으면 그것을, 없으면 별칭의 기본 순서를 쓴다.
func findFallbacksInDB(db *pgxpool.Pool) findFallbacks {
	return func(ctx context.Context, alias, task string) ([]model, error) {
		rows, _ := db.Query(ctx, `
			SELECT `+modelColumns+`
			FROM model_fallbacks f
			JOIN models m ON m.id = f.model_id
			WHERE f.alias = $1 AND m.is_enabled AND f.task_name = (
				SELECT max(task_name) FROM model_fallbacks WHERE alias = $1 AND task_name IN ('', $2)
			)
			ORDER BY f.position`, alias, task)
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (model, error) { return scanModel(row) })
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

// money는 1억분의 1달러를 1로 센 금액이다. DB의 소수점 8자리와 같고, 정수라서 더하고 빼도 오차가 없다.
type money int64

const dollar money = 100_000_000

func (m money) String() string {
	return fmt.Sprintf("%d.%08d", m/dollar, m%dollar)
}

// cost는 실제로 쓴 토큰의 비용을 계산한다.
func (p price) cost(u usage) money {
	cached, written := u.PromptTokensDetails.CachedTokens, u.PromptTokensDetails.CacheWriteTokens
	input := float64(u.PromptTokens-cached-written)*p.Input + float64(cached)*p.CachedInput + float64(written)*p.CacheWrite
	output := float64(u.CompletionTokens) * p.Output
	if p.LongOver > 0 && u.PromptTokens > p.LongOver {
		input *= p.LongInput
		output *= p.LongOutput
	}
	return money(math.Round((input + output) * float64(dollar) / 1_000_000))
}
