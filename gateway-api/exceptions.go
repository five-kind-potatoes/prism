package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// internalAlias는 사내 AI의 별칭이다. 콘솔의 모델 관리에서 이 이름으로 등록한다.
const internalAlias = "prism-local"

// exception은 보안 관리자가 승인한 보안 예외에서 검사 항목 하나를 꺼낸 것이다.
type exception struct {
	ID       int64
	ItemID   int64 // guardrail_items의 번호
	Internal bool  // 사내 AI로만 보낸다
}

// findExceptions는 이 직원에게 오늘 적용 중인 보안 예외를 찾는다. 직원 번호가 0이면 사번으로 찾는다.
type findExceptions func(ctx context.Context, accountID int64, no string) ([]exception, error)

func findExceptionsInDB(db *pgxpool.Pool) findExceptions {
	// 보낼 곳이 비어 있으면 회사 밖으로 나가지 않게 사내 AI로 본다
	const query = `
		SELECT e.id, i.item_id, e.sends_to IS DISTINCT FROM 'external'
		FROM security_exceptions e
		JOIN security_exception_items i ON i.exception_id = e.id
		JOIN login_accounts a ON a.id = e.account_id
		CROSS JOIN (SELECT (now() AT TIME ZONE 'Asia/Seoul')::date AS today) AS d
		WHERE e.status = 'approved' AND e.stopped_at IS NULL AND i.item_id IS NOT NULL
		  AND d.today BETWEEN e.since AND e.through
		  AND (a.is_active OR COALESCE(a.suspended_through < d.today, false))
		  AND `
	return func(ctx context.Context, accountID int64, no string) ([]exception, error) {
		where, value := `a.id = $1`, any(accountID)
		if accountID == 0 {
			where, value = `a.employee_no = lower($1)`, no
		}
		rows, _ := db.Query(ctx, query+where+` ORDER BY e.id, i.item_id`, value)
		return pgx.CollectRows(rows, pgx.RowToStructByPos[exception])
	}
}

// withExceptions는 승인된 항목을 "기록만"으로 바꾼다. 나머지 항목은 그대로 막거나 가린다.
// 예외를 읽지 못하면 예외가 없는 것으로 보고 평소처럼 검사한다.
func (g guards) withExceptions(ctx context.Context, req *chatRequest, find findExceptions) guards {
	if find == nil || req.AccountID == 0 && req.Prism.User == "" {
		return g
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	found, err := find(ctx, req.AccountID, req.Prism.User)
	if err != nil {
		log.Printf("보안 예외를 읽지 못해 적용하지 않음: %v", err)
		return g
	}
	g = slices.Clone(g) // 원래 항목은 다른 요청도 함께 쓴다
	for i := range g {
		if g[i].Action == actLog {
			continue // 원래 그대로 보내는 항목이라 예외가 필요 없다
		}
		for _, e := range found {
			if e.ItemID == g[i].ItemID {
				g[i].exceptions = append(g[i].exceptions, e)
			}
		}
		if len(g[i].exceptions) > 0 {
			g[i].Action = actLog
		}
	}
	return g
}

// noteExceptions는 이 글이 어떤 예외 덕분에 나가는지 적는다.
// 다른 항목과 겹친 값도 빠뜨리지 않게 항목마다 따로 찾는다.
func (m *mask) noteExceptions(text, before string, isContent bool) {
	for i, r := range m.guards {
		if len(r.exceptions) == 0 || len(m.guards[i:i+1].find(text, before, isContent)) == 0 {
			continue
		}
		for _, e := range r.exceptions {
			if !slices.Contains(m.ExceptionIDs, e.ID) {
				m.ExceptionIDs = append(m.ExceptionIDs, e.ID)
			}
			// 사내와 외부로 승인한 예외가 함께 있으면 사내 AI로 보낸다
			m.InternalOnly = m.InternalOnly || e.Internal
		}
	}
}

// findInternal은 사내 AI를 찾는다. 없거나 별칭이 외부 모델에 연결돼 있으면 보내지 않는다.
func (g *gateway) findInternal(ctx context.Context) (model, *failure) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	m, err := g.findModel(ctx, internalAlias)
	if err != nil && !errors.Is(err, errModelNotFound) {
		log.Printf("사내 AI 확인 실패: %v", err)
	}
	if err != nil || !g.providers[m.Provider].Local {
		return model{}, &failure{status: http.StatusServiceUnavailable, kind: "server_error", code: "internal_ai_unavailable",
			message: "사내 AI로만 보낼 수 있는 질문인데 지금은 사내 AI를 쓸 수 없습니다. 관리자에게 문의하세요"}
	}
	return m, nil
}
