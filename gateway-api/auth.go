package main

import (
	"context"
	"crypto/sha256"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// caller는 요청을 보낸 팀과 서비스다.
type caller struct {
	KeyID   int64
	TeamID  int64
	Team    string
	Service string
}

var errKeyNotFound = errors.New("등록되지 않은 키")

// findCaller는 키의 해시로 팀과 서비스를 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type findCaller func(ctx context.Context, keyHash []byte) (caller, error)

// findCallerInDB는 DB에서 키를 찾는다.
func findCallerInDB(db *pgxpool.Pool) findCaller {
	return func(ctx context.Context, keyHash []byte) (caller, error) {
		var c caller
		err := db.QueryRow(ctx, `
			SELECT api_keys.id, teams.id, teams.name, api_keys.name
			FROM api_keys
			JOIN teams ON teams.id = api_keys.team_id
			WHERE api_keys.key_hash = $1`, keyHash,
		).Scan(&c.KeyID, &c.TeamID, &c.Team, &c.Service)
		if errors.Is(err, pgx.ErrNoRows) {
			return caller{}, errKeyNotFound
		}
		return c, err
	}
}

type callerKey struct{}

// callerFrom은 requireKey가 저장한 팀과 서비스를 꺼낸다. requireKey를 거친 요청에서만 쓴다.
func callerFrom(ctx context.Context) caller {
	return ctx.Value(callerKey{}).(caller)
}

// requireKey는 올바른 Prism 키가 있는 요청만 next로 넘긴다.
func requireKey(find findCaller, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		key, ok := bearerKey(r)
		if !ok {
			rejectKey(w, "Authorization 헤더에 'Bearer 키' 형식으로 Prism 키를 보내야 합니다")
			return
		}

		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		hash := sha256.Sum256([]byte(key))
		c, err := find(ctx, hash[:])
		if errors.Is(err, errKeyNotFound) {
			rejectKey(w, "Prism 키가 올바르지 않습니다")
			return
		}
		if err != nil {
			// 키가 틀린 것이 아니라 확인하지 못한 것이므로 401이 아닌 503을 보낸다
			log.Printf("키 확인 실패: %v", err)
			writeError(w, http.StatusServiceUnavailable, "server_error", "key_check_unavailable", "지금은 키를 확인할 수 없습니다. 잠시 후 다시 시도하세요")
			return
		}

		// 3초 제한은 키 확인에만 적용한다. 그래서 ctx가 아닌 r.Context()에 담는다
		next(w, r.WithContext(context.WithValue(r.Context(), callerKey{}, c)))
	}
}

// bearerKey는 "Authorization: Bearer <키>"에서 키를 꺼낸다.
func bearerKey(r *http.Request) (string, bool) {
	scheme, key, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	key = strings.TrimSpace(key)
	return key, strings.EqualFold(scheme, "Bearer") && key != ""
}

func rejectKey(w http.ResponseWriter, message string) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	writeError(w, http.StatusUnauthorized, "invalid_request_error", "invalid_api_key", message)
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
