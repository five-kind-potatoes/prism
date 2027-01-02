package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRequireKey(t *testing.T) {
	validHash := sha256.Sum256([]byte("valid-key"))
	find := func(_ context.Context, keyHash []byte) (caller, error) {
		if bytes.Equal(keyHash, validHash[:]) {
			return caller{KeyID: 1, TeamID: 2, Team: "팀A", Service: "챗봇"}, nil
		}
		return caller{}, errKeyNotFound
	}
	dbDown := func(context.Context, []byte) (caller, error) {
		return caller{}, errors.New("DB 연결 실패")
	}

	fail := func(err error) findCaller {
		return func(context.Context, []byte) (caller, error) { return caller{}, err }
	}

	tests := []struct {
		name       string
		header     string
		find       findCaller
		wantStatus int
		wantBody   string
	}{
		{"올바른 키", "Bearer valid-key", find, 200, `"team":"팀A"`},
		{"bearer 소문자", "bearer valid-key", find, 200, `"service":"챗봇"`},
		{"키 없음", "", find, 401, "invalid_api_key"},
		{"Bearer만 있음", "Bearer ", find, 401, "invalid_api_key"},
		{"다른 인증 방식", "Basic valid-key", find, 401, "invalid_api_key"},
		{"등록되지 않은 키", "Bearer wrong-key", find, 401, "invalid_api_key"},
		{"끝난 로그인", "Bearer prism-login-x", find, 401, "연결 프로그램에서 다시 로그인"},
		{"폐기된 키", "Bearer valid-key", fail(errKeyRevoked), 401, "폐기된"},
		{"만료된 키", "Bearer valid-key", fail(errKeyExpired), 401, "만료된"},
		{"꺼진 키", "Bearer valid-key", fail(errKeyDisabled), 401, "꺼져 있는"},
		{"DB 장애", "Bearer valid-key", dbDown, 503, "key_check_unavailable"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			called := false
			handler := requireKey(tt.find, func(w http.ResponseWriter, r *http.Request) {
				called = true
				showKey(w, r)
			})
			r := httptest.NewRequest("GET", "/v1/key", nil)
			if tt.header != "" {
				r.Header.Set("Authorization", tt.header)
			}
			w := httptest.NewRecorder()
			handler(w, r)

			if w.Code != tt.wantStatus {
				t.Errorf("상태 코드 = %d, 기대값 %d", w.Code, tt.wantStatus)
			}
			if !strings.Contains(w.Body.String(), tt.wantBody) {
				t.Errorf("응답 %s에 %s가 없다", w.Body, tt.wantBody)
			}
			if called != (tt.wantStatus == 200) {
				t.Errorf("다음 처리로 넘어갔는지 = %v", called)
			}
		})
	}
}

func TestRequireKeyXAPIKeyAndAnthropicError(t *testing.T) {
	validHash := sha256.Sum256([]byte("claude-prism-key"))
	find := func(_ context.Context, keyHash []byte) (caller, error) {
		if bytes.Equal(keyHash, validHash[:]) {
			return caller{KeyID: 3, TeamID: 4, Team: "개발팀", Service: "노도현-ClaudeCode"}, nil
		}
		return caller{}, errKeyNotFound
	}

	// x-api-key로 통과해야 한다
	called := false
	handler := requireKey(find, func(w http.ResponseWriter, r *http.Request) {
		called = true
		showKey(w, r)
	})
	r := httptest.NewRequest("POST", "/v1/messages", nil)
	r.Header.Set("x-api-key", "claude-prism-key")
	w := httptest.NewRecorder()
	handler(w, r)
	if w.Code != 200 || !called || !strings.Contains(w.Body.String(), "개발팀") {
		t.Fatalf("x-api-key 응답 = %d %s (called=%v)", w.Code, w.Body.String(), called)
	}

	// /v1/messages 인증 실패는 Anthropic 오류 형식이어야 한다
	r2 := httptest.NewRequest("POST", "/v1/messages", nil)
	r2.Header.Set("x-api-key", "wrong-key")
	w2 := httptest.NewRecorder()
	handler(w2, r2)
	if w2.Code != 401 || !strings.Contains(w2.Body.String(), `"type":"error"`) || !strings.Contains(w2.Body.String(), `"authentication_error"`) {
		t.Fatalf("/v1/messages 401 응답 = %d %s", w2.Code, w2.Body.String())
	}
}

func TestFindCallerByToolToken(t *testing.T) {
	b, c := testDB(t)
	id, _ := hire(t, b, c)
	token := sha256.Sum256([]byte("token" + c.Team))
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := b.db.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	var keyID int64
	if err := b.db.QueryRow(t.Context(), `INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash, account_id, tool)
		VALUES ($1, $2, 'Claude Code', '로그인', sha256($3::bytea), $4, 'claude_code') RETURNING id`, c.TeamID, c.ServiceID, token[:], id).Scan(&keyID); err != nil {
		t.Fatal(err)
	}
	exec(`WITH l AS (INSERT INTO tool_logins (account_id, token_hash, device_name, expires_at) VALUES ($1, sha256($2::bytea), 'PC', now() + interval '1 day') RETURNING id)
		INSERT INTO tool_tokens (token_hash, login_id, api_key_id, expires_at) SELECT $2::bytea, id, $3, now() + interval '1 hour' FROM l`, id, token[:], keyID)
	find := findCallerInDB(b.db)
	check := func(name string, wantOK bool) {
		t.Helper()
		got, err := find(t.Context(), token[:])
		if wantOK && (err != nil || got.KeyID != keyID || got.AccountID != id || got.Service != "Claude Code" || got.OwnerID != c.TeamID) {
			t.Errorf("%s: %+v, 오류 = %v", name, got, err)
		}
		if !wantOK && !errors.Is(err, errKeyNotFound) {
			t.Errorf("%s: 오류 = %v", name, err)
		}
	}
	check("팀을 켜지 않음", false)
	exec(`UPDATE teams SET allows_tool_login = true WHERE id = $1`, c.TeamID)
	check("사용 가능", true)
	exec(`UPDATE login_accounts SET is_active = false WHERE id = $1`, id)
	check("중지된 계정", false)
	exec(`UPDATE login_accounts SET suspended_through = '2020-01-01' WHERE id = $1`, id)
	check("중지 기간이 끝남", true)
	exec(`UPDATE tool_tokens SET expires_at = now() WHERE token_hash = $1`, token[:])
	check("토큰 만료", false)
	exec(`UPDATE tool_tokens SET expires_at = now() + interval '1 hour' WHERE token_hash = $1`, token[:])
	exec(`UPDATE tool_logins SET expires_at = now() WHERE account_id = $1`, id)
	check("로그인 만료", false)
	exec(`UPDATE tool_logins SET expires_at = now() + interval '1 hour' WHERE account_id = $1`, id)
	check("다시 사용 가능", true)
	exec(`DELETE FROM tool_logins WHERE account_id = $1`, id)
	check("로그아웃", false)
}

// 직원용 키는 계정을 중지한 동안만 막히고, 서비스의 키는 영향을 받지 않는다.
func TestSuspendedEmployeeKey(t *testing.T) {
	b, c := testDB(t)
	id, _ := hire(t, b, c)
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := b.db.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	const mine, service = "test-suspended-mine", "test-suspended-service"
	exec(`INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash, account_id)
		VALUES ($1, $2, '내 키', 'test', sha256($3::text::bytea), $5), ($1, $2, '서비스 키', 'test', sha256($4::text::bytea), NULL)`, c.TeamID, c.ServiceID, mine, service, id)
	open := requireKey(findCallerInDB(b.db), requireActive(func(w http.ResponseWriter, r *http.Request) {}))
	check := func(name, key string, want int) {
		t.Helper()
		r := httptest.NewRequest("POST", "/mcp", nil)
		r.Header.Set("Authorization", "Bearer "+key)
		w := httptest.NewRecorder()
		open(w, r)
		if w.Code != want {
			t.Errorf("%s: 상태 = %d, 본문 = %s", name, w.Code, w.Body)
		}
	}
	check("중지 전", mine, http.StatusOK)
	exec(`UPDATE login_accounts SET is_active = false WHERE id = $1`, id)
	check("중지된 직원", mine, http.StatusForbidden)
	check("같은 팀 서비스의 키", service, http.StatusOK)
	exec(`UPDATE login_accounts SET suspended_through = (now() AT TIME ZONE 'Asia/Seoul')::date WHERE id = $1`, id)
	check("중지 마지막 날", mine, http.StatusForbidden)
	exec(`UPDATE login_accounts SET suspended_through = (now() AT TIME ZONE 'Asia/Seoul')::date - 1 WHERE id = $1`, id)
	check("중지 기간이 끝남", mine, http.StatusOK)
	if got := resolveActiveAccountID(t.Context(), b.db, caller{AccountID: id}, ""); got != id {
		t.Errorf("중지가 풀린 직원의 MCP 계정 = %d", got)
	}
}

// 끈 키는 바로 다음 요청부터 막히고, 켜면 같은 키를 그대로 다시 쓴다.
func TestDisabledKey(t *testing.T) {
	b, c := testDB(t)
	hash := sha256.Sum256([]byte("test-disabled-key"))
	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := b.db.Exec(t.Context(), sql, args...); err != nil {
			t.Fatal(err)
		}
	}
	check := func(name string, want error) {
		t.Helper()
		if _, err := findCallerInDB(b.db)(t.Context(), hash[:]); !errors.Is(err, want) {
			t.Errorf("%s: 오류 = %v, 기대값 %v", name, err, want)
		}
	}
	exec(`INSERT INTO api_keys (team_id, service_id, name, key_prefix, key_hash) VALUES ($1, $2, '끌 키', 'test', $3)`, c.TeamID, c.ServiceID, hash[:])
	check("끄기 전", nil)
	exec(`UPDATE api_keys SET disabled_at = now() WHERE key_hash = $1`, hash[:])
	check("끔", errKeyDisabled)
	exec(`UPDATE api_keys SET disabled_at = NULL WHERE key_hash = $1`, hash[:])
	check("다시 켬", nil)
}
