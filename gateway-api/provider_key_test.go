package main

import (
	"context"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func saveTo(logs chan requestLog) saveLog {
	return func(_ context.Context, e requestLog) error { logs <- e; return nil }
}

func chatDirectly(g *gateway, c caller, body string) *httptest.ResponseRecorder {
	return streamDirectly(context.Background(), g, c, body)
}

// streamDirectly는 ctx를 취소해 서비스가 도중에 연결을 끊은 것처럼 만들 수 있다.
func streamDirectly(ctx context.Context, g *gateway, c caller, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(body))
	w := httptest.NewRecorder()
	g.chat(w, r.WithContext(context.WithValue(ctx, callerKey{}, c)))
	return w
}

// console-api/tests/test_providers.py에 같은 값이 있다. 두 서버의 암호화 방식이 달라지면 둘 중 하나가 실패한다.
const (
	testSecret = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
	testSealed = "0000000000000000000000007dd798aad05ff79063cdd0b82a683df20de5d91360eee135325575"
)

func TestOpenKey(t *testing.T) {
	box, err := newBox(testSecret)
	if err != nil {
		t.Fatal(err)
	}
	sealed, _ := hex.DecodeString(testSealed)
	if key, err := openKey(box, "openai", sealed); key != "sk-test-key" || err != nil {
		t.Errorf("키 = %q, 오류 = %v", key, err)
	}
	if _, err := openKey(box, "anthropic", sealed); err == nil {
		t.Error("다른 공급사의 키로 풀렸다")
	}
	if _, err := openKey(box, "openai", sealed[:5]); err == nil {
		t.Error("잘린 값이 풀렸다")
	}
	other, _ := newBox(strings.Replace(testSecret, "AAEC", "AAED", 1))
	if _, err := openKey(other, "openai", sealed); err == nil {
		t.Error("다른 마스터 키로 풀렸다")
	}
	for _, wrong := range []string{"짧음", "c2hvcnQ="} {
		if _, err := newBox(wrong); err == nil {
			t.Errorf("잘못된 마스터 키를 받았다: %q", wrong)
		}
	}
}

func TestChatWithoutProviderKey(t *testing.T) {
	tests := []struct {
		err  error
		code string
	}{
		{errNoProviderKey, "provider_not_configured"},
		{context.DeadlineExceeded, "provider_key_unavailable"},
	}
	for _, tt := range tests {
		g := &gateway{
			providers:     map[string]provider{"fake": {NeedsKey: true}},
			findModel:     findTestModel,
			check:         checkFixed,
			findFallbacks: func(context.Context, string, string) ([]model, error) { return nil, nil },
			timeout:       time.Second,
			findKey:       func(context.Context, string) (string, error) { return "", tt.err },
		}
		if w := chatDirectly(g, caller{}, question); w.Code != http.StatusServiceUnavailable || !strings.Contains(w.Body.String(), tt.code) {
			t.Errorf("응답 = %d %s", w.Code, w.Body)
		}
	}
}
