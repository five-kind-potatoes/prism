package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"net/http"
	"slices"
	"strings"
	"time"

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

// aliasInfo는 등록된 별칭과 연결된 공급사다.
type aliasInfo struct {
	Alias    string
	Provider string
}

// listAliases는 등록된 별칭을 모두 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type listAliases func(ctx context.Context) ([]string, error)

// listAliasInfos는 활성 모델에 연결된 별칭과 공급사 목록을 찾는다.
type listAliasInfos func(ctx context.Context) ([]aliasInfo, error)

func listAliasesInDB(db *pgxpool.Pool) listAliases {
	return func(ctx context.Context) ([]string, error) {
		rows, _ := db.Query(ctx, `SELECT alias FROM model_aliases ORDER BY alias`)
		return pgx.CollectRows(rows, pgx.RowTo[string])
	}
}

func listAliasInfosInDB(db *pgxpool.Pool) listAliasInfos {
	return func(ctx context.Context) ([]aliasInfo, error) {
		rows, _ := db.Query(ctx, `
			SELECT a.alias, m.provider
			FROM model_aliases a
			JOIN models m ON m.id = a.model_id
			WHERE m.is_enabled
			ORDER BY a.alias`)
		return pgx.CollectRows(rows, func(row pgx.CollectableRow) (aliasInfo, error) {
			var info aliasInfo
			err := row.Scan(&info.Alias, &info.Provider)
			return info, err
		})
	}
}

// usableAliases는 이 키로 쓸 수 있는 별칭만 남긴다. prism-auto는 정책에서 허용한 기본 별칭을 모두 쓸 수 있을 때 맨 앞에 넣는다.
func usableAliases(c caller, all []string) []string {
	usable := []string{}
	for _, alias := range all {
		if alias != autoAlias && c.canUse(alias) {
			usable = append(usable, alias)
		}
	}
	missing := func(alias string) bool { return c.policyAllows(alias) && !slices.Contains(usable, alias) }
	if c.canUse(autoAlias) && !missing(defaultFastAlias) && !missing(defaultSmartAlias) {
		usable = slices.Insert(usable, 0, autoAlias)
	}
	return usable
}

// isAnthropicDiscovery는 Claude Code / Anthropic SDK가 /v1/models를 호출했는지 판별한다.
func isAnthropicDiscovery(r *http.Request) bool {
	if r.URL != nil && strings.EqualFold(r.URL.Query().Get("provider"), "anthropic") {
		return true
	}
	if r.Header.Get("anthropic-version") != "" || r.Header.Get("x-api-key") != "" {
		return true
	}
	ua := strings.ToLower(r.Header.Get("User-Agent"))
	return strings.Contains(ua, "claude-cli") || strings.Contains(ua, "claude-code")
}

// showAliases는 이 키로 쓸 수 있는 별칭을 OpenAI의 모델 목록과 같은 모양으로 보여준다. 실제 모델 이름은 알리지 않는다.
func showAliases(list listAliases) http.HandlerFunc {
	return showAliasesWithProviders(list, nil)
}

// showAliasesWithProviders는 Claude Code 게이트웨이 모델 탐색 및 공급사별 필터(?provider=anthropic|openai)를 함께 지원한다.
func showAliasesWithProviders(list listAliases, listInfos listAliasInfos) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()

		caller := callerFrom(r.Context())
		wantProvider := ""
		if r.URL != nil {
			wantProvider = strings.ToLower(strings.TrimSpace(r.URL.Query().Get("provider")))
		}
		anthropicReq := isAnthropicDiscovery(r)
		if anthropicReq && wantProvider == "" {
			wantProvider = "anthropic"
		}

		if listInfos != nil && (wantProvider == "anthropic" || wantProvider == "openai") {
			// prism-auto를 쓸 수 있는 키는 Auto Router(prism-auto)로 일원화한다.
			if caller.canUse(autoAlias) {
				writeJSON(w, http.StatusOK, object{
					"object": "list",
					"data": []object{{
						"id":           autoAlias,
						"type":         "model",
						"object":       "model",
						"display_name": autoAlias,
						"created":      0,
						"created_at":   "2026-01-01T00:00:00Z",
						"owned_by":     "prism",
					}},
					"has_more": false,
				})
				return
			}
			// 관리자가 prism-auto 없이 특정 별칭만 허용한 제한 키는 허용된 별칭을 그대로 보여준다.
			infos, err := listInfos(ctx)
			if err != nil {
				log.Printf("별칭 목록 확인 실패: %v", err)
				writeProtocolError(w, r, http.StatusServiceUnavailable, "server_error", "models_unavailable", "지금은 모델 목록을 확인할 수 없습니다. 잠시 후 다시 시도하세요")
				return
			}
			prefer := isOpenAIProvider
			if wantProvider == "anthropic" {
				prefer = isAnthropicProvider
			}
			var nativeData, bridgedData []object
			for _, info := range infos {
				if info.Alias == autoAlias || !caller.canUse(info.Alias) {
					continue
				}
				item := object{
					"id":           info.Alias,
					"type":         "model",
					"object":       "model",
					"display_name": info.Alias,
					"created":      0,
					"created_at":   "2026-01-01T00:00:00Z",
					"owned_by":     "prism",
				}
				if prefer(info.Provider) {
					nativeData = append(nativeData, item)
				} else {
					bridgedData = append(bridgedData, item)
				}
			}
			data := append(nativeData, bridgedData...)
			if data == nil {
				data = []object{}
			}
			writeJSON(w, http.StatusOK, object{"object": "list", "data": data, "has_more": false})
			return
		}

		all, err := list(ctx)
		if err != nil {
			log.Printf("별칭 목록 확인 실패: %v", err)
			writeError(w, http.StatusServiceUnavailable, "server_error", "models_unavailable", "지금은 모델 목록을 확인할 수 없습니다. 잠시 후 다시 시도하세요")
			return
		}
		data := []object{}
		for _, alias := range usableAliases(caller, all) {
			data = append(data, object{"id": alias, "object": "model", "created": 0, "owned_by": "prism"})
		}
		writeJSON(w, http.StatusOK, object{"object": "list", "data": data})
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
