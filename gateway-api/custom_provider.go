package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 관리자가 콘솔에서 추가한 공급사를 다룬다. 주소를 사람이 입력하므로 코드에 적어 둔 공급사보다 조심한다.

var errNoProvider = errors.New("등록되지 않은 공급사")

// findProvider는 관리자가 추가한 공급사의 주소를 찾는 함수다. 테스트에서는 DB 없이 가짜 함수를 넣는다.
type findProvider func(ctx context.Context, name string) (baseURL string, err error)

// findProviderInDB는 요청마다 DB에서 찾는다. 그래서 추가한 공급사를 다음 요청부터 쓸 수 있다.
func findProviderInDB(db *pgxpool.Pool) findProvider {
	return func(ctx context.Context, name string) (string, error) {
		var url string
		err := db.QueryRow(ctx, `SELECT base_url FROM providers WHERE name = $1 AND base_url IS NOT NULL`, name).Scan(&url)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", errNoProvider
		}
		return url, err
	}
}

// customProvider는 추가한 공급사를 찾는다. 콘솔에서도 확인하지만, DB의 값이 잘못돼도 키가 암호화 없이 나가지 않게 다시 본다.
func (g *gateway) customProvider(ctx context.Context, name string) (provider, error) {
	if g.findProvider == nil {
		return provider{}, errNoProvider
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	url, err := g.findProvider(ctx, name)
	if err != nil {
		return provider{}, err
	}
	if !strings.HasPrefix(url, "https://") && url != g.fakeURL {
		log.Printf("공급사 주소가 https가 아니라 쓰지 않습니다: provider=%s", name)
		return provider{}, errNoProvider
	}
	return provider{BaseURL: url, NeedsKey: true, Custom: true}, nil
}

// clientFor는 공급사를 부를 때 쓸 연결을 고른다.
func (g *gateway) clientFor(p provider) *http.Client {
	if p.Custom && p.BaseURL != g.fakeURL {
		return g.outside
	}
	return g.client
}

// newOutsideClient는 인터넷의 공개 주소에만 연결한다. 실제로 연결할 IP를 보므로,
// 이름은 공개 주소처럼 보여도 내부망을 가리키면 막는다. 다른 주소로 넘기는 응답도 따라가지 않는다.
func newOutsideClient() *http.Client {
	client := newLLMClient()
	transport := client.Transport.(*http.Transport)
	transport.Proxy = nil // 프록시를 거치면 실제 IP를 확인할 수 없다
	transport.DialContext = (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second, Control: onlyPublic}).DialContext
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return client
}

func onlyPublic(_, address string, _ syscall.RawConn) error {
	to, err := netip.ParseAddrPort(address)
	if err != nil {
		return err
	}
	if !isPublic(to.Addr()) {
		return fmt.Errorf("내부망 주소에는 연결하지 않음: %s", to.Addr())
	}
	return nil
}

// notPublic은 IsPrivate 등으로 걸러지지 않지만 인터넷의 공개 주소가 아닌 범위다.
var notPublic = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // 통신사나 쿠버네티스의 내부 주소
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"), // 아래 셋은 IPv4 주소를 감싼 IPv6 주소다
	netip.MustParsePrefix("64:ff9b:1::/48"),
	netip.MustParsePrefix("2002::/16"),
}

func isPublic(ip netip.Addr) bool {
	ip = ip.Unmap()
	if !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return false
	}
	for _, block := range notPublic {
		if block.Contains(ip) {
			return false
		}
	}
	return true
}

// withMaxTokens는 답변 길이 상한을 max_tokens로 보낸다. max_completion_tokens는 OpenAI가 새로 바꾼 이름이라,
// 모르는 공급사는 거부하거나 무시한다. 무시하면 답변이 길어져 예산에서 뺀 최대 비용을 넘는다.
func (req chatRequest) withMaxTokens() chatRequest {
	fields := make(map[string]json.RawMessage, len(req.fields)+1)
	for name, value := range req.fields {
		fields[name] = value
	}
	delete(fields, "max_completion_tokens")
	fields["max_tokens"], _ = json.Marshal(req.MaxTokens)
	req.fields = fields
	return req
}

// checked는 추가한 공급사가 알려준 사용량을 확인한다. 말이 안 되는 값이면 모르는 것으로 보고 최대 비용으로 정산한다.
// 추론에 쓴 토큰을 total_tokens에만 넣는 공급사가 있어, 남는 토큰은 출력으로 센다.
func (u *usage) checked() *usage {
	if u == nil {
		return nil
	}
	cached, written := u.PromptTokensDetails.CachedTokens, u.PromptTokensDetails.CacheWriteTokens
	if min(u.PromptTokens, u.CompletionTokens, cached, written) < 0 || cached+written > u.PromptTokens {
		return nil
	}
	fixed := *u
	if hidden := u.TotalTokens - u.PromptTokens - u.CompletionTokens; hidden > 0 {
		fixed.CompletionTokens += hidden
	}
	return &fixed
}
