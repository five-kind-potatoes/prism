// Package provider는 여러 AI 회사를 OpenAI 호환 형식 하나로 부른다.
//
// # 읽는 순서
//
//  1. catalog.json: AI 회사 이름과 주소를 적은 목록. 여기부터 보면 편하다.
//  2. catalog.go(이 파일): 그 목록을 읽어 온다.
//  3. errors.go: 회사마다 다른 오류에 같은 이름을 붙인다.
//  4. client.go: AI 회사를 부르는 코드. Chat, Stream, do 순서로 본다.
//  5. client_test.go: 가짜 AI 회사로 돌려 보는 시험.
//
// # 자주 나오는 Go 문법
//
//   - x := 값: 변수 x를 새로 만든다. 이미 있는 변수에 넣을 때는 = 만 쓴다.
//   - func 이름(받는 것) (돌려주는 것): 함수. 값을 여러 개 돌려주기도 한다.
//   - 값, err := 함수(): 결과와 오류를 같이 받는다. 바로 뒤에 나오는
//     if err != nil은 오류가 났는지 보는 줄이다. nil은 Python의 None.
//   - type 이름 struct { ... }: 칸 여러 개를 묶은 자료형. Python의 dataclass와 비슷하다.
//   - func (c *Client) Chat(...): Client의 메서드. c가 Python의 self 자리다.
//   - *Client의 *: 복사하지 않고 원본을 가리킨다. &값은 그 원본의 위치.
//   - []string: 문자열 목록. map[string]string은 Python의 dict.
//   - defer 할일: 함수가 끝날 때 실행한다. 연결 닫기 같은 뒷정리에 쓴다.
//   - 이름이 대문자로 시작하면 다른 폴더에서도 쓰고, 소문자면 이 폴더 안에서만 쓴다.
package provider

// 가져다 쓰는 도구. _가 붙은 embed는 아래 //go:embed 때문에 넣었다.
import (
	_ "embed"
	"encoding/json"
)

// Provider는 AI 회사 하나의 연결 정보다. 회사마다 다른 점은 모두 여기에 적고, 부르는 코드는 하나만 둔다.
type Provider struct {
	// 오른쪽 `json:"id"`는 catalog.json의 어느 칸을 읽을지 적은 것이다.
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
	// NoModelList가 true이면 모델 목록을 주지 않는 회사다(Bedrock). Models를 부르면 404가 온다.
	NoModelList bool `json:"no_model_list"`
	// Docs는 위 값을 확인한 공식 문서다.
	Docs string `json:"docs"`
}

// 빌드할 때 catalog.json 내용을 catalogJSON에 넣는다. 서버에 파일을 따로 올리지 않아도 된다.
// 바로 아래 //go:embed 줄은 주석처럼 보여도 Go가 읽는 명령이라 지우면 안 된다.
//
//go:embed catalog.json
var catalogJSON []byte

// catalog는 catalogJSON을 읽어 만든 회사 목록이다. 프로그램이 켜질 때 한 번 만든다.
// 끝에 붙은 ()는 앞의 함수를 바로 실행한다.
var catalog = func() []Provider {
	var list []Provider
	// Unmarshal은 JSON을 Go 자료로 바꾼다.
	// 목록이 깨졌으면 panic으로 멈춘다. 틀린 목록을 들고 서버가 켜지면 더 곤란하다.
	if err := json.Unmarshal(catalogJSON, &list); err != nil {
		panic("catalog.json 형식이 잘못되었습니다: " + err.Error())
	}
	return list
}()

// Catalog는 연결할 수 있는 AI 회사 목록을 돌려준다.
// 복사본을 주므로 받은 쪽에서 고쳐도 원본 목록은 그대로다.
func Catalog() []Provider { return append([]Provider(nil), catalog...) }

// Find는 목록에서 AI 회사를 찾는다.
// 찾은 회사와 찾았는지 여부(true/false)를 같이 돌려준다.
func Find(id string) (Provider, bool) {
	// 하나씩 꺼내 p에 담는다. _ 자리에는 순번이 오는데 쓸 일이 없어 버린다.
	for _, p := range catalog {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}
