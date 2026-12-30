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
		{"폐기된 키", "Bearer valid-key", fail(errKeyRevoked), 401, "폐기된"},
		{"만료된 키", "Bearer valid-key", fail(errKeyExpired), 401, "만료된"},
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
