package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/url"
	"slices"
	"strings"
)

// providerAdapter는 공급사별 API 형식(OpenAI, Anthropic Claude, 로컬 모델, 향후 Gemini·Grok 등)을
// Prism의 통합 OpenAI 요청/응답 형식으로 변환한다.
type providerAdapter interface {
	buildRequest(baseURL string, m model, req chatRequest, apiKey string) (out *http.Request, size int, ignored []string, err error)
	readAnswer(body []byte) (openAIJSON []byte, used *usage, err error)
	newStreamTranslator() func(data []byte) ([][]byte, error)
}

// provider는 LLM 공급사의 주소와 연결 어댑터다.
type provider struct {
	BaseURL  string
	NeedsKey bool            // 등록된 공급사 키가 있어야 한다. 가짜 LLM이나 로컬 모델은 키가 없을 수 있다
	Local    bool            // 회사 내부에서 직접 띄우는 로컬 모델인지 (향후 민감 질문 외부 폴백 제어에 사용)
	Adapter  providerAdapter // 비어 있으면 기본 OpenAI 어댑터를 쓴다
}

func (p provider) adapter() providerAdapter {
	if p.Adapter != nil {
		return p.Adapter
	}
	return defaultOpenAIAdapter
}

// newRequest는 어댑터를 통해 LLM 공급사에 보낼 요청을 만든다.
func (p provider) newRequest(m model, req chatRequest, key string) (out *http.Request, size int, ignored []string, err error) {
	return p.adapter().buildRequest(p.BaseURL, m, req, key)
}

// readAnswer는 완성된 답변을 어댑터를 통해 OpenAI 형식으로 읽는다.
func (p provider) readAnswer(body []byte) ([]byte, *usage, error) {
	return p.adapter().readAnswer(body)
}

// newStreamTranslator는 스트리밍 답변 조각을 OpenAI 조각으로 바꾸는 변환기를 돌려준다.
func (p provider) newStreamTranslator() func(data []byte) ([][]byte, error) {
	return p.adapter().newStreamTranslator()
}

// openAIAdapter는 OpenAI 및 OpenAI 호환 공급사(로컬 vLLM/Ollama, Grok 등)용 어댑터다.
type openAIAdapter struct {
	maxTokensField string // 비어 있으면 "max_completion_tokens". 일부 호환 공급사는 "max_tokens" 사용
	noStreamUsage  bool   // true면 stream_options.include_usage를 보내지 않는다
	noDefaultLimit bool   // true면 서비스가 정하지 않은 답변 길이 상한을 채우지 않는다
}

var defaultOpenAIAdapter = openAIAdapter{}

// vllmAdapter는 회사 서버에서 vLLM으로 실행하는 사내 LLM용이다. 상한이 모델의 최대 길이보다 크면 vLLM이 요청을 거부하므로,
// 서비스가 정하지 않았을 때는 비워 두고 vLLM이 남은 길이에 맞추게 한다.
var vllmAdapter = openAIAdapter{noDefaultLimit: true}

func (a openAIAdapter) tokenLimitField() string {
	if a.maxTokensField != "" {
		return a.maxTokensField
	}
	return "max_completion_tokens"
}

func (a openAIAdapter) buildRequest(baseURL string, m model, req chatRequest, apiKey string) (*http.Request, int, []string, error) {
	body, err := req.openAIBody(m, a)
	if err != nil {
		return nil, 0, nil, err
	}
	out, err := http.NewRequest(http.MethodPost, strings.TrimRight(baseURL, "/")+"/chat/completions", bytes.NewReader(body))
	if err != nil {
		return nil, 0, nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		out.Header.Set("Authorization", "Bearer "+apiKey)
	}
	return out, len(body), nil, nil
}

func (openAIAdapter) readAnswer(body []byte) ([]byte, *usage, error) {
	return answerFromOpenAI(body)
}

func (openAIAdapter) newStreamTranslator() func(data []byte) ([][]byte, error) {
	return passThrough
}

// claudeAdapter는 Anthropic Messages API(/messages) 전용 어댑터다.
type claudeAdapter struct {
	apiVersion string // 비어 있으면 기본 버전("2026-10-21") 사용
}

var defaultClaudeAdapter = claudeAdapter{apiVersion: "2026-10-21"}

func (a claudeAdapter) version() string {
	if a.apiVersion != "" {
		return a.apiVersion
	}
	return "2026-10-21"
}

func (a claudeAdapter) buildRequest(baseURL string, m model, req chatRequest, apiKey string) (*http.Request, int, []string, error) {
	body, ignored, err := req.claudeBody(m)
	if err != nil {
		return nil, 0, nil, err
	}
	out, err := http.NewRequest(http.MethodPost, strings.TrimRight(baseURL, "/")+"/messages", bytes.NewReader(body))
	if err != nil {
		return nil, 0, nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	out.Header.Set("anthropic-version", a.version())
	out.Header.Set("x-api-key", apiKey)
	return out, len(body), ignored, nil
}

func (claudeAdapter) readAnswer(body []byte) ([]byte, *usage, error) {
	return answerFromClaude(body)
}

func (claudeAdapter) newStreamTranslator() func(data []byte) ([][]byte, error) {
	return new(claudeStream).translate
}

// geminiAdapter는 Google Gemini REST API(generateContent / streamGenerateContent) 전용 어댑터다.
type geminiAdapter struct{}

var defaultGeminiAdapter = geminiAdapter{}

func (geminiAdapter) buildRequest(baseURL string, m model, req chatRequest, apiKey string) (*http.Request, int, []string, error) {
	body, ignored, err := req.geminiBody(m)
	if err != nil {
		return nil, 0, nil, err
	}
	modelName := strings.TrimPrefix(m.Name, "models/")
	endpoint := strings.TrimRight(baseURL, "/") + "/models/" + url.PathEscape(modelName)
	if req.Stream {
		endpoint += ":streamGenerateContent?alt=sse"
	} else {
		endpoint += ":generateContent"
	}
	out, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, 0, nil, err
	}
	out.Header.Set("Content-Type", "application/json")
	if apiKey != "" {
		out.Header.Set("x-goog-api-key", apiKey)
	}
	return out, len(body), ignored, nil
}

func (geminiAdapter) readAnswer(body []byte) ([]byte, *usage, error) {
	return answerFromGemini(body)
}

func (geminiAdapter) newStreamTranslator() func(data []byte) ([][]byte, error) {
	return new(geminiStream).translate
}

// answerFromOpenAI는 답변을 그대로 두고 사용량만 읽는다. 서비스가 쓰는 형식과 같기 때문이다.
func answerFromOpenAI(body []byte) ([]byte, *usage, error) {
	var parsed struct {
		Usage *usage `json:"usage"`
	}
	err := json.Unmarshal(body, &parsed)
	return body, parsed.Usage, err
}

// providerOutOfCreditPhrases는 공급사 크레딧·월 한도가 소진됐을 때 오류 본문에 담기는 문구다(소문자).
// Claude·OpenAI·Gemini 일부는 400이나 429로 내려오므로 문구로 감지해 대체 모델로 전환한다.
var providerOutOfCreditPhrases = []string{
	"insufficient_quota",
	"credit balance is too low",
	"credit_balance_too_low",
	"reached your api usage limits",
	"enforced_spend_limit_reached",
	"prepayment credits are depleted",
}

func isProviderOutOfCredit(status int, body []byte) bool {
	if status == http.StatusPaymentRequired {
		return true
	}
	lower := strings.ToLower(string(body))
	return slices.ContainsFunc(providerOutOfCreditPhrases, func(phrase string) bool {
		return strings.Contains(lower, phrase)
	})
}
