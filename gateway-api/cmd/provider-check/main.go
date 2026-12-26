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

// 프로그램은 main부터 실행된다. 어댑터를 어떻게 쓰는지 궁금하면 여기를 위에서부터 읽으면 된다.
func main() {
	// 명령 뒤에 붙인 -provider, -model 값을 읽는다. 값을 꺼낼 때는 *id처럼 쓴다.
	id := flag.String("provider", "", "AI 회사")
	model := flag.String("model", "", "모델 이름. 비우면 쓸 수 있는 모델만 보여준다")
	flag.Parse()

	// 회사를 안 적었으면 목록만 보여준다.
	if *id == "" {
		for _, p := range provider.Catalog() {
			fmt.Printf("%-11s %-20s %s\n", p.ID, p.Name, p.BaseURL)
		}
		return
	}

	// 명령에 키를 적으면 기록에 남으므로 환경변수에서 읽는다.
	key := os.Getenv("PROVIDER_API_KEY")
	p, ok := provider.Find(*id)
	// mock이면 가짜 AI 회사를 잠깐 켜서 그쪽으로 부른다.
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

	// 30초 동안 아무것도 안 오면 포기한다.
	ctx, client := context.Background(), provider.NewClient(30*time.Second)
	// 1번: 키가 맞는지 본다. 모델 목록을 주지 않는 회사는 건너뛰고 2번에서 키까지 확인한다.
	if p.NoModelList {
		if *model == "" {
			exit(p.Name + "은(는) 모델 목록을 주지 않습니다. -model에 모델 이름을 적어 주세요")
		}
		fmt.Println("1. 키 확인 건너뜀: 모델 목록을 주지 않는 회사")
	} else {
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
	}

	// 2번: 짧은 질문을 보내고 답변을 한 번에 받는다.
	req := provider.Request{Model: *model, MaxTokens: 1000, Messages: []provider.Message{{Role: "user", Content: "한 문장으로 인사해 줘"}}}
	res, err := client.Chat(ctx, p, key, req)
	if err != nil {
		exit("2. 한 번에 받기 실패: " + err.Error())
	}
	show("2. 한 번에 받기", res)

	// 3번: 같은 질문을 실시간으로 받는다. 조각이 몇 번 오는지 pieces로 센다.
	pieces := 0
	res, err = client.Stream(ctx, p, key, req, func(string) error { pieces++; return nil })
	if err != nil {
		exit("3. 실시간으로 받기 실패: " + err.Error())
	}
	show(fmt.Sprintf("3. 실시간으로 받기(조각 %d개)", pieces), res)
}

// show는 결과를 한 줄로 찍는다. 토큰 수가 안 오면 금액을 못 구하니 따로 알린다.
func show(title string, res *provider.Result) {
	tokens := "토큰 수를 주지 않음(금액 계산 불가)"
	if res.Usage != nil {
		tokens = fmt.Sprintf("입력 %d, 출력 %d 토큰", res.Usage.InputTokens, res.Usage.OutputTokens)
	}
	fmt.Printf("%s 통과: %q, 끝난 이유 %s, %s\n", title, res.Content, res.FinishReason, tokens)
}

// exit는 이유를 찍고 끝낸다. 1은 실패했을 때 쓰는 번호다.
func exit(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(1)
}
