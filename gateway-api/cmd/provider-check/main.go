// provider-check는 AI 회사 하나를 실제로 불러 보고 "연결 가능"으로 올려도 되는지 확인한다.
//
//	go run ./cmd/provider-check                                  회사 목록 보기
//	go run ./cmd/provider-check -provider mock -model mock-ok    키 없이 가짜 회사로 시험
//	go run ./cmd/provider-check -provider openai -model 모델이름   키는 환경변수 PROVIDER_API_KEY로 넣는다
package main

import (
	"context"
	"flag"
	"fmt"
	"net/http/httptest"
	"os"
	"time"

	"github.com/five-kind-potatoes/prism/gateway-api/internal/mockprovider"
	"github.com/five-kind-potatoes/prism/gateway-api/internal/provider"
)

func main() {
	id := flag.String("provider", "", "AI 회사")
	model := flag.String("model", "", "모델 이름. 비우면 쓸 수 있는 모델만 보여준다")
	flag.Parse()

	if *id == "" {
		for _, p := range provider.Catalog() {
			fmt.Printf("%-11s %-20s %s\n", p.ID, p.Name, p.BaseURL)
		}
		return
	}

	key := os.Getenv("PROVIDER_API_KEY")
	p, ok := provider.Find(*id)
	if *id == "mock" {
		server := httptest.NewServer(mockprovider.Handler())
		defer server.Close()
		p, ok = provider.Provider{ID: "mock", BaseURL: server.URL, MaxTokensField: "max_tokens", StreamUsage: true}, true
		key = mockprovider.Key
	}
	if !ok {
		exit("목록에 없는 AI 회사입니다: " + *id)
	}
	if key == "" {
		exit("환경변수 PROVIDER_API_KEY에 키를 넣어 주세요")
	}

	ctx, client := context.Background(), provider.NewClient(30*time.Second)
	names, err := client.Models(ctx, p, key)
	if err != nil {
		exit("1. 키 확인 실패: " + err.Error())
	}
	fmt.Printf("1. 키 확인 통과: 모델 %d개\n", len(names))
	if *model == "" {
		for _, name := range names {
			fmt.Println("  ", name)
		}
		return
	}

	req := provider.Request{Model: *model, MaxTokens: 1000, Messages: []provider.Message{{Role: "user", Content: "한 문장으로 인사해 줘"}}}
	res, err := client.Chat(ctx, p, key, req)
	if err != nil {
		exit("2. 한 번에 받기 실패: " + err.Error())
	}
	show("2. 한 번에 받기", res)

	pieces := 0
	res, err = client.Stream(ctx, p, key, req, func(string) error { pieces++; return nil })
	if err != nil {
		exit("3. 실시간으로 받기 실패: " + err.Error())
	}
	show(fmt.Sprintf("3. 실시간으로 받기(조각 %d개)", pieces), res)
}

func show(title string, res *provider.Result) {
	tokens := "토큰 수를 주지 않음(금액 계산 불가)"
	if res.Usage != nil {
		tokens = fmt.Sprintf("입력 %d, 출력 %d 토큰", res.Usage.InputTokens, res.Usage.OutputTokens)
	}
	fmt.Printf("%s 통과: %q, 끝난 이유 %s, %s\n", title, res.Content, res.FinishReason, tokens)
}

func exit(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}
