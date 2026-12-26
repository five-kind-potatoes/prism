// Package provider는 여러 AI 회사를 OpenAI 호환 형식 하나로 부른다.
package provider

import (
	_ "embed"
	"encoding/json"
)

// Provider는 AI 회사 하나의 연결 정보다. 회사마다 다른 점은 모두 여기에 적고, 부르는 코드는 하나만 둔다.
type Provider struct {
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

//go:embed catalog.json
var catalogJSON []byte

var catalog = func() []Provider {
	var list []Provider
	if err := json.Unmarshal(catalogJSON, &list); err != nil {
		panic("catalog.json 형식이 잘못되었습니다: " + err.Error())
	}
	return list
}()

// Catalog는 연결할 수 있는 AI 회사 목록을 돌려준다.
func Catalog() []Provider { return append([]Provider(nil), catalog...) }

// Find는 목록에서 AI 회사를 찾는다.
func Find(id string) (Provider, bool) {
	for _, p := range catalog {
		if p.ID == id {
			return p, true
		}
	}
	return Provider{}, false
}
