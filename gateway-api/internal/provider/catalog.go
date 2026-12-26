// Package provider는 여러 AI 회사를 OpenAI 호환 형식 하나로 부른다.
//
// # 읽는 순서
//
//  1. catalog.json: AI 회사 목록. 코드가 아니라 자료라서 가장 읽기 쉽다.
//  2. catalog.go(이 파일): 그 목록을 읽어 온다.
//  3. errors.go: 회사마다 다른 오류를 같은 이름으로 정리한다.
//  4. client.go: 실제로 AI 회사를 부른다. Chat → Stream → do 순서로 보면 된다.
//  5. client_test.go: 위 코드가 맞게 움직이는지 가짜 AI 회사로 시험한다.
//
// # 자주 나오는 Go 문법
//
//   - x := 값: 변수 x를 새로 만들고 값을 넣는다. 이미 있는 변수에 넣을 때는 = 를 쓴다.
//   - func 이름(받는 것) (돌려주는 것): 함수. Go는 값을 여러 개 돌려줄 수 있다.
//   - 값, err := 함수(): 결과와 오류를 함께 받는다. 바로 뒤의 if err != nil은
//     "오류가 있으면"이라는 뜻이다. nil은 "없음"이고 Python의 None과 같다.
//   - type 이름 struct { ... }: 여러 칸을 묶은 자료 모양. Python의 dataclass와 비슷하다.
//   - func (c *Client) Chat(...): Client에 딸린 함수(메서드). c는 Python의 self와 같다.
//   - *Client의 *: 복사본이 아니라 원본을 가리킨다. &값은 "이 값의 원본 위치"다.
//   - []string: 글자 목록. map[string]string: 이름표와 값의 짝(Python의 dict).
//   - defer 할일: 지금이 아니라 이 함수가 끝날 때 한다. 주로 뒷정리에 쓴다.
//   - 대문자로 시작하는 이름은 다른 폴더에서도 쓸 수 있고, 소문자는 이 폴더에서만 쓴다.
package provider

// 다른 곳에서 가져다 쓰는 도구들이다. 앞에 _가 붙은 embed는 아래 //go:embed를 쓰려고 켜 두는 것이다.
import (
	_ "embed"
	"encoding/json"
)

// Provider는 AI 회사 하나의 연결 정보다. 회사마다 다른 점은 모두 여기에 적고, 부르는 코드는 하나만 둔다.
type Provider struct {
	// 오른쪽의 `json:"id"`는 "catalog.json의 id 칸을 여기에 넣어라"라는 이름표다.
	ID      string `json:"id"`
	Name    string `json:"name"`
	BaseURL string `json:"base_url"`
	// MaxTokensField는 답변 최대 길이를 보낼 때 쓰는 칸 이름이다.
	MaxTokensField string `json:"max_tokens_field"`
	// StreamUsage가 true이면 실시간 답변에서 토큰 수를 달라고 따로 요청한다(stream_options).
	// 공식 문서에서 지원을 확인하지 못한 회사는 false로 두고, 회사가 보내 주면 읽는다.
	StreamUsage bool `json:"stream_usage"`
	// ModelsHeaders는 모델 목록을 볼 때 더 필요한 헤더다(Claude의 버전 헤더).
	ModelsHeaders map[string]string `json:"models_headers"`
	// Docs는 위 값을 확인한 공식 문서다.
	Docs string `json:"docs"`
}

// 아래 줄은 설명이 아니라 명령이다. 프로그램을 만들 때 catalog.json 내용을 catalogJSON에 넣어 준다.
// 그래서 서버에 catalog.json 파일을 따로 올리지 않아도 된다.
//
//go:embed catalog.json
var catalogJSON []byte

// catalog는 위에서 받은 글자를 Provider 목록으로 바꾼 것이다. 프로그램이 켜질 때 한 번만 만든다.
// 맨 끝의 ()는 "만든 함수를 바로 실행하라"는 뜻이다.
var catalog = func() []Provider {
	var list []Provider
	// Unmarshal은 JSON 글자를 Go 자료로 바꾼다. 목록이 잘못됐으면 panic으로 프로그램을 바로 멈춘다.
	// 잘못된 목록으로 서버가 켜지는 것보다 안전하기 때문이다.
	if err := json.Unmarshal(catalogJSON, &list); err != nil {
		panic("catalog.json 형식이 잘못되었습니다: " + err.Error())
	}
	return list
}()

// Catalog는 연결할 수 있는 AI 회사 목록을 돌려준다.
// 원본이 아니라 복사본을 준다. 받은 쪽이 고쳐도 원본 목록은 그대로다.
func Catalog() []Provider { return append([]Provider(nil), catalog...) }

// Find는 목록에서 AI 회사를 찾는다.
// 값을 2개 돌려준다. 앞은 찾은 회사, 뒤는 찾았는지 여부(true/false)다.
func Find(id string) (Provider, bool) {
	// 목록을 하나씩 꺼내 p에 담는다. _ 자리는 순번인데 쓰지 않아서 버린다.
	for _, p := range catalog {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}
