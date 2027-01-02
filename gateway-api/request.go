package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

// chatRequest는 서비스가 보낸 질문이다.
type chatRequest struct {
	Alias     string
	Stream    bool
	WantUsage bool // 스트리밍 끝에 토큰 사용량을 받겠다고 했는지
	MaxTokens int  // 답변 하나의 출력 토큰 상한. 서비스가 정하지 않으면 defaultMaxTokens
	Answers   int  // 만들 답변의 개수(n)
	Prism     prismInfo
	AccountID int64 // 질문한 직원. 모르면 0이고, 보안 예외와 정책을 찾을 때 쓴다
	TeamID    int64 // 돈을 내는 팀. 직원을 모를 때 이 팀의 정책을 따른다
	repeats   bool  // 같은 지시문을 조금 전에도 보냈다. Claude가 기억하게 표시한다

	// Prism이 모르는 항목(temperature 등)도 그대로 전달하려고 원본을 보관한다
	fields map[string]json.RawMessage
}

// prismInfo는 서비스가 "prism" 항목에 담아 보내는 정보다. LLM에는 보내지 않는다.
type prismInfo struct {
	Task          string      `json:"task"`
	PromptVersion string      `json:"prompt_version"`
	User          string      `json:"user"`       // 서비스를 쓴 직원의 내부 ID. 감사 로그에 남긴다
	RunID         string      `json:"run_id"`     // 에이전트 작업 하나에서 발생한 LLM·MCP 호출을 묶는 ID
	Restart       bool        `json:"restart"`    // 답변 도중 끊기면 재시작 신호를 받고 처음부터 다시 받을 수 있는지
	Fresh         bool        `json:"fresh"`      // 저장한 답변을 쓰지 않고 새로 만든다. "다시 생성"을 누른 요청이다
	References    []reference `json:"references"` // 8단계의 품질 평가에 쓴다. 지금은 형식만 확인하고 저장하지 않는다
}

type reference struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Text    string `json:"text"`
}

// parseChat은 요청이 올바른지 확인한다. 오류 문구는 서비스에 그대로 보여준다.
func parseChat(body []byte) (chatRequest, error) {
	var req chatRequest
	if err := json.Unmarshal(body, &req.fields); err != nil || req.fields == nil {
		return req, errors.New("요청 본문이 올바른 JSON 객체가 아닙니다")
	}
	if json.Unmarshal(req.fields["model"], &req.Alias) != nil || !validLabel(req.Alias) || req.Alias == "" {
		return req, errors.New("model에 모델 이름을 적어야 합니다")
	}
	var messages []map[string]json.RawMessage
	if json.Unmarshal(req.fields["messages"], &messages) != nil || len(messages) == 0 {
		return req, errors.New("messages에 메시지를 하나 이상 넣어야 합니다")
	}
	if raw, ok := req.fields["stream"]; ok && json.Unmarshal(raw, &req.Stream) != nil {
		return req, errors.New("stream은 true 또는 false여야 합니다")
	}
	if raw, ok := req.fields["stream_options"]; ok {
		var options struct {
			IncludeUsage bool `json:"include_usage"`
		}
		if json.Unmarshal(raw, &options) != nil {
			return req, errors.New("stream_options 형식이 올바르지 않습니다")
		}
		req.WantUsage = options.IncludeUsage
	}
	req.MaxTokens, req.Answers = defaultMaxTokens, 1
	for _, name := range []string{"max_tokens", "max_completion_tokens"} { // 둘 다 있으면 뒤의 것을 쓴다
		if raw := req.fields[name]; !isNull(raw) && (json.Unmarshal(raw, &req.MaxTokens) != nil || req.MaxTokens < 1 || req.MaxTokens > 1_000_000) {
			return req, errors.New(name + "는 1부터 1000000까지의 정수여야 합니다")
		}
	}
	if raw := req.fields["n"]; !isNull(raw) && (json.Unmarshal(raw, &req.Answers) != nil || req.Answers < 1 || req.Answers > 128) {
		return req, errors.New("n은 1부터 128까지의 정수여야 합니다")
	}
	if raw, ok := req.fields["prism"]; ok {
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.DisallowUnknownFields() // 항목 이름의 오타를 바로 알 수 있게 한다
		if err := decoder.Decode(&req.Prism); err != nil {
			return req, errors.New("prism에는 task, prompt_version, user, run_id, restart, fresh, references만 올바른 형식으로 넣을 수 있습니다")
		}
	}
	if !validLabel(req.Prism.Task) || !validLabel(req.Prism.PromptVersion) || !validLabel(req.Prism.User) || !validLabel(req.Prism.RunID) {
		return req, errors.New("prism의 task, prompt_version, user, run_id는 100자 이하여야 하고 줄바꿈을 넣을 수 없습니다")
	}
	for _, ref := range req.Prism.References {
		if ref.ID == "" || !validLabel(ref.ID) || !validLabel(ref.Version) {
			return req, errors.New("prism.references에는 id가 필요하고, id와 version은 100자 이하여야 합니다")
		}
	}
	return req, nil
}

func validLabel(s string) bool {
	return utf8.RuneCountInString(s) <= 100 && !strings.ContainsFunc(s, unicode.IsControl)
}

// bodyFor는 기본 OpenAI 어댑터로 LLM 공급사에 보낼 본문을 만든다.
func (req chatRequest) bodyFor(m model) ([]byte, error) {
	return req.openAIBody(m, defaultOpenAIAdapter)
}

// openAIBody는 OpenAI 또는 OpenAI 호환 공급사에 보낼 본문을 만든다.
func (req chatRequest) openAIBody(m model, adapter openAIAdapter) ([]byte, error) {
	fields := make(map[string]json.RawMessage, len(req.fields))
	for name, value := range req.fields {
		fields[name] = value
	}
	delete(fields, "prism")
	fields["model"], _ = json.Marshal(m.Name)

	limitField := adapter.tokenLimitField()
	if limitField == "max_tokens" {
		if isNull(fields["max_tokens"]) {
			fields["max_tokens"], _ = json.Marshal(req.MaxTokens)
		}
		delete(fields, "max_completion_tokens")
	} else if isNull(fields["max_completion_tokens"]) && isNull(fields["max_tokens"]) && !adapter.noDefaultLimit {
		fields[limitField], _ = json.Marshal(req.MaxTokens) // 상한이 있어야 최대 비용을 알 수 있다
	}

	if needsNoReasoningForTools(m) && !isNull(fields["tools"]) && isNull(fields["reasoning_effort"]) {
		fields["reasoning_effort"] = json.RawMessage(`"none"`) // 서비스가 직접 정한 값은 바꾸지 않는다
	}

	if req.Stream && !adapter.noStreamUsage {
		// 비용을 기록하려면 사용량이 필요하므로, 서비스가 요청하지 않아도 항상 받는다
		options := map[string]json.RawMessage{}
		if raw, ok := fields["stream_options"]; ok {
			if err := json.Unmarshal(raw, &options); err != nil {
				return nil, err
			}
		}
		if options == nil { // stream_options가 null인 경우
			options = map[string]json.RawMessage{}
		}
		options["include_usage"] = json.RawMessage("true")
		fields["stream_options"], _ = json.Marshal(options)
	}
	return json.Marshal(fields)
}

// needsNoReasoningForTools는 도구를 쓸 때 추론을 꺼야 하는 모델인지 알려준다.
// 이 모델들은 Chat Completions에서 reasoning_effort 없이 도구를 보내면 400으로 거부한다.
// gpt-6.2-sol과 gpt-6.3-astra도 거부하지만 추론을 끌 수 없어, 지금은 도구를 쓸 수 없다.
func needsNoReasoningForTools(m model) bool {
	return m.Provider == "openai" && (m.Name == "gpt-6-luna" || m.Name == "gpt-6.1-terra")
}
