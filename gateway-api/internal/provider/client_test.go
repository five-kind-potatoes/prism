package provider

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/five-kind-potatoes/prism/gateway-api/internal/mockprovider"
)

// Go는 이름이 Test로 시작하는 함수를 시험으로 보고 하나씩 실행한다.
// 실행하는 명령은 go test ./... 이다. t.Error는 틀렸다고 적고 계속하고, t.Fatal은 그 시험을 바로 멈춘다.
//
// want는 가짜 AI 회사가 돌려줘야 하는 정답이다.
const want = "가짜 답변: 안녕"

// ask는 시험용 질문을 만든다.
func ask(model string) Request {
	return Request{Model: model, Messages: []Message{{Role: "user", Content: "안녕"}}, MaxTokens: 100}
}

// mock은 가짜 AI 회사를 켜고, 시험이 끝나면 자동으로 끈다. 오래 기다리지 않도록 0.3초만 기다리게 했다.
func mock(t *testing.T) (*Client, Provider) {
	server := httptest.NewServer(mockprovider.Handler())
	t.Cleanup(server.Close)
	return NewClient(300 * time.Millisecond), Provider{ID: "mock", BaseURL: server.URL, MaxTokensField: "max_tokens", StreamUsage: true}
}

// kind는 받은 오류가 우리가 정리한 오류(provider.Error)인지 확인하고 꺼내 준다.
func kind(t *testing.T, err error) *Error {
	t.Helper()
	var e *Error
	if !errors.As(err, &e) {
		t.Fatalf("provider.Error가 아님: %v", err)
	}
	return e
}

// 한 번에 받은 답변, 끝난 이유, 토큰 수가 맞는지 본다.
func TestChat(t *testing.T) {
	c, p := mock(t)
	for _, model := range []string{"mock-ok", "mock-parts"} {
		res, err := c.Chat(context.Background(), p, mockprovider.Key, ask(model))
		if err != nil {
			t.Fatal(model, err)
		}
		if res.Content != want || res.FinishReason != "stop" || res.Usage == nil || *res.Usage != (Usage{10, 5}) {
			t.Errorf("%s: %+v", model, res)
		}
	}
}

// 실시간으로 받은 조각이 2개이고, 이어 붙이면 정답이 되는지 본다.
func TestStream(t *testing.T) {
	c, p := mock(t)
	for _, model := range []string{"mock-ok", "mock-no-done"} {
		var got []string
		res, err := c.Stream(context.Background(), p, mockprovider.Key, ask(model), func(s string) error { got = append(got, s); return nil })
		if err != nil {
			t.Fatal(model, err)
		}
		if len(got) != 2 || res.Content != want || res.Usage == nil || *res.Usage != (Usage{10, 5}) {
			t.Errorf("%s: 조각 %q, 결과 %+v", model, got, res)
		}
	}
	// 토큰 수를 못 받았으면 0이 아니라 모름으로 남아야 한다
	p.StreamUsage = false
	res, err := c.Stream(context.Background(), p, mockprovider.Key, ask("mock-ok"), func(string) error { return nil })
	if err != nil || res.Usage != nil {
		t.Errorf("usage는 nil이어야 함: %+v %v", res, err)
	}
}

// 상황마다 오류 이름과 예비 모델로 바꿔도 되는지가 맞는지 본다.
// cases는 "모델, 나와야 할 오류, 예비 모델 가능 여부"를 적은 표다.
func TestErrors(t *testing.T) {
	c, p := mock(t)
	cases := []struct {
		model    string
		kind     Kind
		fallback bool
	}{
		{"mock-401", KindBadKey, false},
		{"mock-403", KindNoAccess, false},
		{"mock-429", KindRateLimited, true},
		{"mock-quota", KindNoCredit, false},
		{"mock-500", KindServer, true},
		{"mock-slow", KindTimeout, true},
		{"mock-error-200", KindServer, true},
	}
	for _, tc := range cases {
		_, chatErr := c.Chat(context.Background(), p, mockprovider.Key, ask(tc.model))
		_, streamErr := c.Stream(context.Background(), p, mockprovider.Key, ask(tc.model), func(string) error { return nil })
		for _, err := range []error{chatErr, streamErr} {
			if e := kind(t, err); e.Kind != tc.kind || e.CanFallback() != tc.fallback {
				t.Errorf("%s: %s, 예비 모델 %v", tc.model, e.Kind, e.CanFallback())
			}
		}
	}
}

// 답변이 나가기 시작한 뒤에는 받은 데까지 돌려주고 예비 모델로 바꾸지 않는다.
func TestStreamBreaks(t *testing.T) {
	c, p := mock(t)
	for model, k := range map[string]Kind{"mock-cut": KindInterrupted, "mock-stall": KindTimeout} {
		res, err := c.Stream(context.Background(), p, mockprovider.Key, ask(model), func(string) error { return nil })
		if e := kind(t, err); e.Kind != k || !e.Started || e.CanFallback() || res.Content != "가짜 답변: " {
			t.Errorf("%s: %+v %+v", model, e, res)
		}
	}
}

// 요청한 쪽이 멈추면 AI 회사 오류가 아니라 canceled로 기록되는지 본다.
func TestCallerStops(t *testing.T) {
	c, p := mock(t)
	ctx, cancel := context.WithCancel(context.Background())
	_, err := c.Stream(ctx, p, mockprovider.Key, ask("mock-stall"), func(string) error { cancel(); return nil })
	if e := kind(t, err); e.Kind != KindCanceled {
		t.Errorf("%+v", e)
	}
	_, err = c.Stream(context.Background(), p, mockprovider.Key, ask("mock-ok"), func(string) error { return io.ErrClosedPipe })
	if e := kind(t, err); e.Kind != KindCanceled {
		t.Errorf("%+v", e)
	}
}

// 모델 목록을 받는지, 틀린 키는 오류에 그대로 드러나지 않는지 본다.
func TestModelsAndWrongKey(t *testing.T) {
	c, p := mock(t)
	names, err := c.Models(context.Background(), p, mockprovider.Key)
	if err != nil || len(names) != len(mockprovider.Models) {
		t.Errorf("%v %v", names, err)
	}
	_, err = c.Models(context.Background(), p, "sk-secret-1234")
	if e := kind(t, err); e.Kind != KindBadKey || strings.Contains(e.Error(), "sk-secret-1234") {
		t.Errorf("틀린 키로 분류하고 키는 가려야 함: %v", e)
	}
}

// AI 회사가 다른 주소로 넘기라고 해도 따라가지 않아 키가 새지 않는지 본다.
func TestRedirectDoesNotLeakKey(t *testing.T) {
	leaked := false
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { leaked = true }))
	defer other.Close()
	first := httptest.NewServer(http.RedirectHandler(other.URL, http.StatusTemporaryRedirect))
	defer first.Close()
	_, err := NewClient(time.Second).Chat(context.Background(), Provider{ID: "x", BaseURL: first.URL}, "k", ask("m"))
	if err == nil || leaked {
		t.Errorf("다른 주소로 따라가면 안 됨: %v", err)
	}
}

// 목록의 모든 회사가 같은 코드로 올바른 주소와 칸을 보내는지 본다.
func TestCatalogRequests(t *testing.T) {
	if len(Catalog()) == 0 {
		t.Fatal("목록이 비어 있음")
	}
	seen := map[string]bool{}
	for _, p := range Catalog() {
		if seen[p.ID] || p.Name == "" || p.Docs == "" || !strings.HasPrefix(p.BaseURL, "https://") || strings.HasSuffix(p.BaseURL, "/") {
			t.Errorf("목록 값이 잘못됨: %+v", p)
		}
		seen[p.ID] = true
		var path, auth string
		var got map[string]any
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			path, auth = r.URL.Path, r.Header.Get("Authorization")
			json.NewDecoder(r.Body).Decode(&got)
			io.WriteString(w, "data: [DONE]\n\n")
		}))
		p.BaseURL = server.URL
		_, err := NewClient(time.Second).Stream(context.Background(), p, "k", ask("m"), func(string) error { return nil })
		server.Close()
		_, options := got["stream_options"]
		if err != nil || path != "/chat/completions" || auth != "Bearer k" || got[p.MaxTokensField] != 100.0 || options != p.StreamUsage {
			t.Errorf("%s: %v %s %s %v", p.ID, err, path, auth, got)
		}
	}
}
