package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"
)

// withCustom은 fake를 코드가 아니라 콘솔에서 추가한 공급사로 바꾼다.
func withCustom(allowed bool) func(*gateway) {
	return func(g *gateway) {
		url := g.providers["fake"].BaseURL
		delete(g.providers, "fake")
		g.findProvider = func(_ context.Context, name string) (string, error) {
			if name != "fake" {
				return "", errNoProvider
			}
			return url, nil
		}
		g.outside = newOutsideClient()
		if allowed {
			g.fakeURL = url
		}
	}
}

func TestCustomProvider(t *testing.T) {
	var got map[string]any
	var auth string
	url, logs := startGateway(t, func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		got = nil
		json.NewDecoder(r.Body).Decode(&got)
		// 추론에 쓴 토큰 30개를 total_tokens에만 넣는 공급사
		io.WriteString(w, `{"choices":[{"message":{"content":"답"}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":45}}`)
	}, time.Second, withCustom(true))

	for _, limit := range []string{"", `,"max_tokens":77`, `,"max_completion_tokens":77`} {
		resp := ask(t, t.Context(), url, strings.TrimSuffix(question, "}")+limit+"}")
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("상태 = %d", resp.StatusCode)
		}
		want := 77.0
		if limit == "" {
			want = defaultMaxTokens
		}
		if _, sent := got["max_completion_tokens"]; sent || got["max_tokens"] != want || auth != "Bearer provider-key" {
			t.Errorf("%q: 보낸 본문 = %v, 키 = %q", limit, got, auth)
		}
		if e := nextLog(t, logs); e.Usage == nil || e.Usage.CompletionTokens != 35 {
			t.Errorf("사용량 = %+v", e.Usage)
		}
	}
}

func TestCustomProviderNeedsHTTPS(t *testing.T) {
	url, _ := startGateway(t, func(http.ResponseWriter, *http.Request) {
		t.Error("https가 아닌 주소를 불렀다")
	}, time.Second, withCustom(false))
	body, _ := io.ReadAll(ask(t, t.Context(), url, question).Body)
	if !strings.Contains(string(body), "provider_not_configured") {
		t.Errorf("응답 = %s", body)
	}
}

func TestOutsideClientRefusesPrivateNetwork(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("내부망 주소에 연결했다")
	}))
	defer server.Close()
	for _, url := range []string{server.URL, strings.Replace(server.URL, "127.0.0.1", "localhost", 1)} {
		if _, err := newOutsideClient().Get(url); err == nil || !strings.Contains(err.Error(), "내부망") {
			t.Errorf("%s: 오류 = %v", url, err)
		}
	}
}

func TestIsPublic(t *testing.T) {
	for ip, want := range map[string]bool{
		"8.8.8.8": true, "2606:4700::1111": true,
		"127.0.0.1": false, "10.0.0.1": false, "172.18.0.3": false, "192.168.0.1": false,
		"169.254.169.254": false, "100.64.0.1": false, "0.0.0.0": false, "::1": false,
		"fd00::1": false, "fe80::1": false, "::ffff:10.0.0.1": false, "64:ff9b::a00:1": false,
	} {
		if got := isPublic(netip.MustParseAddr(ip)); got != want {
			t.Errorf("isPublic(%s) = %t", ip, got)
		}
	}
}

func TestUsageChecked(t *testing.T) {
	wrong := []usage{{PromptTokens: -1}, {CompletionTokens: -1}, {PromptTokens: 1}}
	wrong[2].PromptTokensDetails.CachedTokens = 2
	for _, u := range wrong {
		if got := u.checked(); got != nil {
			t.Errorf("잘못된 사용량을 받았다: %+v", got)
		}
	}
	if (*usage)(nil).checked() != nil {
		t.Error("없는 사용량이 생겼다")
	}
}
