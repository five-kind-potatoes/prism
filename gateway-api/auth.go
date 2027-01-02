package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// caller는 요청을 보낸 팀과 서비스다.
type caller struct {
	KeyID         int64
	OwnerID       int64 // 서비스를 운영하는 팀. 분당 한도를 이 팀으로 센다
	TeamID        int64 // 돈을 내는 팀. 처음에는 운영하는 팀이고, findPayer가 직원의 팀으로 바꾼다
	Team          string
	ServiceID     int64 // 배포하는 동안 이전 버전의 콘솔이 발급한 키는 서비스가 없어 0이다
	Service       string
	BilledTo      string
	AccountID     int64    // 금액을 한도에 셀 직원. 처음에는 직원용 키의 주인이고, 서비스의 키면 0이다
	Aliases       []string // 이 키로 쓸 수 있는 별칭. 비어 있으면 모두 쓸 수 있다
	PolicyAliases []string // 정책과 회사 기준에서 허용한 별칭. nil이면 모두 쓸 수 있다
	Limits        limits
	Saving        saving
	Suspended     bool // 직원용 키인데 그 직원의 계정이 중지됐다. 서비스의 키는 늘 false다
}

// saving은 서비스마다 정한 비용 줄이기 설정이다(services 테이블). 비어 있으면 모두 꺼져 있다.
type saving struct {
	Reuse        string // 저장한 답변을 다시 쓸 범위. off, same, similar
	ReuseMinutes int    // 답변을 저장해 두는 시간
	ReuseVersion int    // 저장한 답변을 비울 때마다 는다
	KeepTurns    int    // 긴 대화에서 남길 최근 질문 수. 0이면 줄이지 않는다
}

// canUse는 키와 정책이 모두 이 별칭을 허용하는지 확인한다.
func (c caller) canUse(alias string) bool {
	return (len(c.Aliases) == 0 || slices.Contains(c.Aliases, alias)) && c.policyAllows(alias)
}

var (
	errKeyNotFound = errors.New("등록되지 않은 키")
	errKeyRevoked  = errors.New("폐기된 키")
	errKeyExpired  = errors.New("만료된 키")
	errKeyDisabled = errors.New("꺼진 키")
)

// findCaller는 키의 해시로 팀과 서비스를 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type findCaller func(ctx context.Context, keyHash []byte) (caller, error)

// findCallerInDB는 요청마다 DB에서 키를 찾는다. 그래서 키를 폐기하거나 끄면 다음 요청부터 거부한다.
func findCallerInDB(db *pgxpool.Pool) findCaller {
	return func(ctx context.Context, keyHash []byte) (caller, error) {
		c, err := findCallerBy(ctx, db, `api_keys.key_hash = $1`, keyHash)
		if errors.Is(err, errKeyNotFound) {
			return findCallerBy(ctx, db, byToolToken, keyHash)
		}
		return c, err
	}
}

// canLogIn은 계정(login_accounts a)이 중지되지 않았는지다. 기간을 정한 중지는 마지막 날이 지나면 저절로 풀린다.
const canLogIn = `(a.is_active OR COALESCE(a.suspended_through < (now() AT TIME ZONE 'Asia/Seoul')::date, false))`

// byToolToken은 연결 프로그램의 로그인으로 받은 짧은 토큰을 찾는다(console-api의 tool_login.py가 만든다).
// 로그아웃하거나, 계정을 중지하거나, 팀의 개발 도구 로그인을 끄면 다음 요청부터 찾지 못한다.
const byToolToken = `api_keys.id = (
	SELECT t.api_key_id FROM tool_tokens t
	JOIN tool_logins l ON l.id = t.login_id
	JOIN login_accounts a ON a.id = l.account_id
	JOIN teams mine ON mine.id = a.team_id
	WHERE t.token_hash = $1 AND t.expires_at > now() AND l.expires_at > now() AND mine.allows_tool_login
	  AND ` + canLogIn + `)`

func findCallerBy(ctx context.Context, db *pgxpool.Pool, where string, hash []byte) (caller, error) {
	var c caller
	var revoked, expired, disabled bool
	l := &c.Limits
	err := db.QueryRow(ctx, `
			SELECT api_keys.id, teams.id, teams.name, COALESCE(services.id, 0), api_keys.name, api_keys.allowed_aliases,
			       api_keys.revoked_at IS NOT NULL, COALESCE(api_keys.expires_at <= now(), false), api_keys.disabled_at IS NOT NULL,
			       (teams.monthly_budget_usd * 100000000)::bigint, teams.on_limit, COALESCE(teams.low_cost_alias, ''),
			       teams.requests_per_minute, teams.tokens_per_minute, api_keys.requests_per_minute, api_keys.tokens_per_minute,
			       (services.monthly_limit_usd * 100000000)::bigint, COALESCE(services.billed_to, ''), COALESCE(api_keys.account_id, 0),
			       EXISTS (SELECT 1 FROM org_line(teams.id) o JOIN teams up ON up.id = o.id WHERE up.org_budget_usd IS NOT NULL),
			       COALESCE(services.answer_reuse, 'off'), COALESCE(services.answer_reuse_minutes, 0), COALESCE(services.answer_reuse_version, 0), COALESCE(services.keep_turns, 0),
			       EXISTS (SELECT 1 FROM login_accounts a WHERE a.id = api_keys.account_id AND NOT `+canLogIn+`)
			FROM api_keys
			JOIN teams ON teams.id = api_keys.team_id
			LEFT JOIN services ON services.id = api_keys.service_id
			WHERE `+where, hash,
	).Scan(&c.KeyID, &c.TeamID, &c.Team, &c.ServiceID, &c.Service, &c.Aliases, &revoked, &expired, &disabled,
		&l.Budget, &l.OnLimit, &l.LowCostAlias, &l.TeamRPM, &l.TeamTPM, &l.KeyRPM, &l.KeyTPM, &l.Service, &c.BilledTo, &c.AccountID, &l.HasOrg,
		&c.Saving.Reuse, &c.Saving.ReuseMinutes, &c.Saving.ReuseVersion, &c.Saving.KeepTurns, &c.Suspended)
	c.OwnerID = c.TeamID
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return caller{}, errKeyNotFound
	case err == nil && revoked:
		return caller{}, errKeyRevoked
	case err == nil && expired:
		return caller{}, errKeyExpired
	case err == nil && disabled:
		return caller{}, errKeyDisabled
	}
	return c, err
}

// toolTokenPrefix는 로그인으로 받은 토큰의 앞부분이다. 안내 글을 고르는 데만 쓴다.
const toolTokenPrefix = "prism-login-"

type callerKey struct{}

// callerFrom은 requireKey가 저장한 팀과 서비스를 꺼낸다. requireKey를 거친 요청에서만 쓴다.
func callerFrom(ctx context.Context) caller {
	return ctx.Value(callerKey{}).(caller)
}

// requireKey는 올바른 Prism 키가 있는 요청만 next로 넘긴다.
func requireKey(find findCaller, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key, ok := prismKey(r)
		if !ok {
			rejectKeyFor(w, r, "Authorization 헤더(Bearer) 또는 x-api-key 헤더로 Prism 키를 보내야 합니다")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		hash := sha256.Sum256([]byte(key))
		c, err := find(ctx, hash[:])
		switch {
		case errors.Is(err, errKeyNotFound):
			message := "Prism 키가 올바르지 않습니다"
			if strings.HasPrefix(key, toolTokenPrefix) {
				message = "Prism 로그인이 끝났습니다. 연결 프로그램에서 다시 로그인해 주세요"
			}
			rejectKeyFor(w, r, message)
			return
		case errors.Is(err, errKeyRevoked):
			rejectKeyFor(w, r, "폐기된 Prism 키입니다. 관리자에게 새 키를 받으세요")
			return
		case errors.Is(err, errKeyExpired):
			rejectKeyFor(w, r, "만료된 Prism 키입니다. 관리자에게 키 교체를 요청하세요")
			return
		case errors.Is(err, errKeyDisabled):
			rejectKeyFor(w, r, "꺼져 있는 Prism 키입니다. 관리자에게 문의하세요")
			return
		}
		if err != nil {
			// 키가 틀린 것이 아니라 확인하지 못한 것이므로 401이 아닌 503을 보낸다
			log.Printf("키 확인 실패: %v", err)
			writeProtocolError(w, r, http.StatusServiceUnavailable, "server_error", "key_check_unavailable", "지금은 키를 확인할 수 없습니다. 잠시 후 다시 시도하세요")
			return
		}

		// 3초 제한은 키 확인에만 적용한다. 그래서 ctx가 아닌 r.Context()에 담는다
		next(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, c)))
	}
}

// requireActive는 계정이 중지된 직원의 키를 막는다. requireKey 뒤에서 실행된다.
// AI에 묻는 주소에는 쓰지 않는다. 그쪽은 findPayer가 막고 사용 기록까지 남긴다.
// 키를 폐기한 것은 아니어서 중지가 풀리면 그 키를 다시 쓸 수 있다.
func requireActive(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if c := callerFrom(r.Context()); c.Suspended {
			log.Printf("중지된 직원의 키 거부: key=%d %s", c.KeyID, r.URL.Path)
			writeProtocolError(w, r, http.StatusForbidden, "invalid_request_error", "employee_inactive", suspendedMessage)
			return
		}
		next(w, r)
	}
}

const suspendedMessage = "사용이 중지된 직원입니다. 관리자에게 문의하세요"

// prismKey는 "Authorization: Bearer <키>" 또는 Claude Code용 "x-api-key: <키>"에서 Prism 키를 꺼낸다.
func prismKey(r *http.Request) (string, bool) {
	if auth := r.Header.Get("Authorization"); auth != "" {
		return bearerKey(r)
	}
	key := strings.TrimSpace(r.Header.Get("x-api-key"))
	return key, key != ""
}

// bearerKey는 "Authorization: Bearer <키>"에서 키를 꺼낸다.
func bearerKey(r *http.Request) (string, bool) {
	scheme, key, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	key = strings.TrimSpace(key)
	return key, strings.EqualFold(scheme, "Bearer") && key != ""
}

func rejectKeyFor(w http.ResponseWriter, r *http.Request, message string) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	writeProtocolError(w, r, http.StatusUnauthorized, "invalid_request_error", "invalid_api_key", message)
}

func rejectKey(w http.ResponseWriter, message string) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	writeError(w, http.StatusUnauthorized, "invalid_request_error", "invalid_api_key", message)
}

// writeProtocolError는 경로에 맞는 형식(Anthropic 또는 OpenAI)으로 오류를 보낸다.
func writeProtocolError(w http.ResponseWriter, r *http.Request, status int, kind, code, message string) {
	if strings.HasPrefix(r.URL.Path, "/v1/messages") {
		writeAnthropicError(w, status, kind, code, message)
		return
	}
	writeError(w, status, kind, code, message)
}

// writeAnthropicError는 Anthropic Messages API(Claude Code)가 기대하는 형식으로 오류를 보낸다.
func writeAnthropicError(w http.ResponseWriter, status int, kind, code, message string) {
	errType := anthropicErrorType(status, kind, code)
	writeJSON(w, status, map[string]any{
		"type":  "error",
		"error": map[string]any{"type": errType, "message": message},
	})
}

func anthropicErrorType(status int, kind, code string) string {
	switch {
	case status == http.StatusUnauthorized:
		return "authentication_error"
	case status == http.StatusForbidden:
		return "permission_error"
	case status == http.StatusNotFound:
		return "not_found_error"
	case status == http.StatusRequestEntityTooLarge:
		return "request_too_large"
	case status == http.StatusTooManyRequests || kind == "rate_limit_error" || code == "budget_exceeded" || code == "service_limit_exceeded" || code == "employee_limit_exceeded" || code == "org_budget_exceeded":
		return "rate_limit_error"
	case status >= 400 && status < 500:
		return "invalid_request_error"
	case status == http.StatusServiceUnavailable:
		return "overloaded_error"
	default:
		return "api_error"
	}
}

// writeError는 OpenAI API와 같은 모양으로 오류를 보낸다.
func writeError(w http.ResponseWriter, status int, kind, code, message string) {
	writeJSON(w, status, errorBody(kind, code, message))
}

func errorBody(kind, code, message string) map[string]any {
	return map[string]any{
		"error": map[string]any{"message": message, "type": kind, "param": nil, "code": code},
	}
}

// showKey는 요청에 쓴 키가 어느 팀과 서비스의 것인지 보여준다.
func showKey(w http.ResponseWriter, r *http.Request) {
	c := callerFrom(r.Context())
	writeJSON(w, http.StatusOK, map[string]string{"team": c.Team, "service": c.Service})
}
