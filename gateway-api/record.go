package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"log"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// requestLog는 request_logs 테이블의 한 줄이다. 질문과 답변 원문은 담지 않는다.
type requestLog struct {
	ID           string
	Caller       caller
	Prism        prismInfo
	Alias        string
	Requested    string         // 라우터를 거친 요청이 처음 부른 별칭. 거치지 않았으면 비어 있다
	RouteReason  string         // 라우터가 Alias를 고른 이유
	Route        *routeDecision // 라우터의 판단 근거. 라우터를 거치지 않았으면 nil
	Model        model
	Stream       bool
	Status       int
	ErrorCode    string
	PersonalInfo map[string]int // 막거나 가린 값의 종류와 개수. 값 자체는 담지 않는다
	LoggedInfo   map[string]int // "기록만" 하는 항목에 걸린 값의 종류와 개수
	Confidential *float64       // 질문이 회사 기밀인 정도(0~1). 검사하지 않았으면 nil
	ExceptionIDs []int64        // 질문을 통과시킨 보안 예외의 번호
	Usage        *usage         // 공급사가 알려주지 않으면 nil
	Budget       *money         // 예산에서 뺀 금액. LLM을 부르지 않았으면 nil
	Attempts     int            // LLM을 호출한 횟수
	Reused       string         // 저장한 답변을 다시 썼으면 same 또는 similar
	Saved        *money         // 다시 써서 아낀 금액
	TrimmedTurns int            // 대화가 길어 보내지 않은 앞부분의 질문 수
	FirstTokenMS *int64
	LatencyMS    int64
}

type saveLog func(ctx context.Context, entry requestLog) error

func saveLogInDB(db *pgxpool.Pool) saveLog {
	return func(ctx context.Context, e requestLog) error { return insertLog(ctx, db, e) }
}

// execer는 DB 연결이나 트랜잭션이다.
type execer interface {
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func insertLog(ctx context.Context, db execer, e requestLog) error {
	// 사용량을 모르면 0이 아니라 빈칸(NULL)으로 둔다. 0이면 무료로 오해할 수 있다
	var input, output *int
	var cost *string
	if e.Usage != nil {
		amount := e.Model.Price.cost(*e.Usage).String()
		input, output, cost = &e.Usage.PromptTokens, &e.Usage.CompletionTokens, &amount
	}
	var budget *string
	if e.Budget != nil {
		amount := e.Budget.String()
		budget = &amount
	}
	var saved *string
	if e.Saved != nil {
		amount := e.Saved.String()
		saved = &amount
	}
	personal, err := countsJSON(e.PersonalInfo)
	if err != nil {
		return err
	}
	logged, err := countsJSON(e.LoggedInfo)
	if err != nil {
		return err
	}
	_, err = db.Exec(ctx, `
			INSERT INTO request_logs (
				id, team_id, api_key_id, task_name, prompt_version,
				model_alias, provider, provider_model, is_streaming,
				status_code, error_code, input_tokens, output_tokens, cost_usd,
				first_token_ms, latency_ms, user_id, personal_info, budget_usd, attempts,
				requested_alias, route_reason, logged_info, account_id, confidential_score, run_id, exception_ids,
				answer_reuse, saved_usd, trimmed_turns
			) VALUES ($1, $2, $3, NULLIF($4, ''), NULLIF($5, ''), $6, NULLIF($7, ''), NULLIF($8, ''), $9, $10, NULLIF($11, ''), $12, $13, $14, $15, $16,
				NULLIF($17, ''), $18::jsonb, $19::numeric, $20,
				NULLIF($21, ''), NULLIF($22, ''), $23::jsonb, NULLIF($24::bigint, 0), $25, NULLIF($26, ''), $27,
				NULLIF($28, ''), $29::numeric, NULLIF($30::int, 0))`,
		e.ID, e.Caller.TeamID, e.Caller.KeyID, e.Prism.Task, e.Prism.PromptVersion,
		e.Alias, e.Model.Provider, e.Model.Name, e.Stream,
		e.Status, e.ErrorCode, input, output, cost,
		e.FirstTokenMS, e.LatencyMS, e.Prism.User, personal, budget, e.Attempts,
		e.Requested, e.RouteReason, logged, e.Caller.AccountID, e.Confidential, e.Prism.RunID, e.ExceptionIDs,
		e.Reused, saved, e.TrimmedTurns)
	if err != nil || e.Route == nil {
		return err
	}
	return insertRoute(ctx, db, e.ID, *e.Route)
}

// insertRoute는 라우터의 판단 근거를 남긴다. 학습한 라우터가 답하지 않았으면 점수를 비워 둔다.
func insertRoute(ctx context.Context, db execer, id string, d routeDecision) error {
	var score *float64
	var factors *string
	if d.LearnedAlias != "" {
		score = &d.LearnedScore
		if d.Factors != nil {
			data, err := json.Marshal(d.Factors)
			if err != nil {
				return err
			}
			text := string(data)
			factors = &text
		}
	}
	_, err := db.Exec(ctx, `
		INSERT INTO route_logs (request_id, picked_alias, score, threshold, factors, router_version, took_ms)
		VALUES ($1, $2, $3, $4, $5::jsonb, NULLIF($6, ''), $7)`,
		id, d.Picked, score, d.Threshold, factors, d.Version, d.Took.Milliseconds())
	return err
}

// countsJSON은 하나도 없으면 빈칸(NULL)으로 남기도록 nil을 돌려준다.
func countsJSON(counts map[string]int) (*string, error) {
	if len(counts) == 0 {
		return nil, nil
	}
	data, err := json.Marshal(counts)
	text := string(data)
	return &text, err
}

// record는 예산을 예약하지 않고 끝난 요청을 기록한다. 예약한 요청은 budget.settle이 정산과 함께 기록한다. 저장에 실패해도 답변에는 영향을 주지 않는다.
func (g *gateway) record(ctx context.Context, entry requestLog) {
	// 서비스가 연결을 끊어도 기록은 남기도록 요청의 취소와 분리한다
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := g.save(ctx, entry); err != nil {
		log.Printf("요청 기록 저장 실패: id=%s team=%d status=%d usage=%+v: %v", entry.ID, entry.Caller.TeamID, entry.Status, entry.Usage, err)
	}
}

// newRequestID는 무작위 UUID(버전 4)를 만든다.
func newRequestID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}
