package provider

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	maxBody  = 16 << 20 // 한 번에 받는 답변의 최대 크기
	maxError = 64 << 10 // 오류 내용은 앞부분만 읽는다
)

// Message는 대화 한 줄이다. Role은 system, user, assistant 중 하나다.
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// Request는 AI 회사에 보낼 요청이다. 모든 회사에서 되는 것만 담는다.
type Request struct {
	Model     string
	Messages  []Message
	MaxTokens int // 0이면 보내지 않는다
}

// Usage는 토큰 수다.
type Usage struct {
	InputTokens  int `json:"prompt_tokens"`
	OutputTokens int `json:"completion_tokens"`
}

// Result는 끝난 답변이다. Usage가 nil이면 AI 회사가 토큰 수를 주지 않은 것이다(0과 다르다).
type Result struct {
	Content      string
	FinishReason string
	Usage        *Usage
}

// Client는 모든 AI 회사를 같은 방법으로 부른다. 여러 요청이 함께 써도 된다.
type Client struct {
	http *http.Client
	wait time.Duration
}

// NewClient의 wait는 AI 회사가 아무것도 보내지 않을 때 기다리는 시간이다.
// 전체 시간이 아니므로 긴 답변도 조각이 계속 오면 끊지 않는다.
func NewClient(wait time.Duration) *Client {
	return &Client{
		wait: wait,
		http: &http.Client{
			// 다른 주소로 넘기라는 응답을 따라가면 키가 엉뚱한 곳으로 갈 수 있다
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		},
	}
}

// Chat은 답변을 한 번에 받는다.
func (c *Client) Chat(ctx context.Context, p Provider, key string, req Request) (*Result, error) {
	cl, err := c.do(ctx, p, key, http.MethodPost, "/chat/completions", body(p, req, false))
	if err != nil {
		return nil, err
	}
	defer cl.close()

	raw, readErr := io.ReadAll(io.LimitReader(cl, maxBody))
	if readErr != nil {
		return nil, cl.fail(KindInterrupted, readErr.Error())
	}
	var out completion
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, cl.fail(KindServer, "답변 형식을 읽을 수 없음")
	}
	if out.Error != nil {
		return nil, cl.fail(KindServer, string(out.Error))
	}
	if len(out.Choices) == 0 {
		return nil, cl.fail(KindServer, "답변이 비어 있음")
	}
	first := out.Choices[0]
	return &Result{Content: string(first.Message.Content), FinishReason: first.FinishReason, Usage: out.Usage}, nil
}

// Stream은 답변을 조각마다 onText로 넘기고, 끝나면 전체 답변과 토큰 수를 돌려준다.
// 도중에 끊기면 그때까지 받은 답변과 오류를 함께 돌려준다. onText가 오류를 주면 멈춘다.
func (c *Client) Stream(ctx context.Context, p Provider, key string, req Request, onText func(string) error) (*Result, error) {
	cl, err := c.do(ctx, p, key, http.MethodPost, "/chat/completions", body(p, req, true))
	if err != nil {
		return nil, err
	}
	defer cl.close()

	var text strings.Builder
	res := &Result{}
	stop := func(kind Kind, detail string) (*Result, error) {
		res.Content = text.String()
		return res, cl.fail(kind, detail)
	}

	lines := bufio.NewScanner(cl)
	lines.Buffer(make([]byte, 0, 64<<10), maxBody)
	for lines.Scan() {
		// 빈 줄과 ":"로 시작하는 줄(연결 유지용)은 건너뛴다
		data, ok := strings.CutPrefix(lines.Text(), "data:")
		if !ok {
			continue
		}
		data = strings.TrimSpace(data)
		if data == "" {
			continue
		}
		if data == "[DONE]" {
			res.Content = text.String()
			return res, nil
		}
		var part completion
		if err := json.Unmarshal([]byte(data), &part); err != nil {
			return stop(KindInterrupted, "답변 조각의 형식을 읽을 수 없음")
		}
		if part.Error != nil {
			return stop(KindServer, string(part.Error))
		}
		if part.Usage != nil {
			res.Usage = part.Usage
		}
		if len(part.Choices) == 0 { // 토큰 수만 담긴 마지막 조각
			continue
		}
		choice := part.Choices[0]
		if choice.FinishReason != "" {
			res.FinishReason = choice.FinishReason
		}
		if piece := string(choice.Delta.Content); piece != "" {
			text.WriteString(piece)
			cl.started = true
			if err := onText(piece); err != nil {
				return stop(KindCanceled, "답변을 받는 쪽이 멈춤")
			}
		}
	}
	if err := lines.Err(); err != nil {
		return stop(KindInterrupted, err.Error())
	}
	// [DONE] 없이 끝나도 끝난 이유를 받았으면 다 받은 것이다
	if res.FinishReason == "" {
		return stop(KindInterrupted, "답변이 끝나기 전에 연결이 닫힘")
	}
	res.Content = text.String()
	return res, nil
}

// Models는 그 키로 쓸 수 있는 모델 이름을 돌려준다. 관리자가 키를 넣을 때 하는 연결 시험에도 쓴다.
func (c *Client) Models(ctx context.Context, p Provider, key string) ([]string, error) {
	cl, err := c.do(ctx, p, key, http.MethodGet, "/models", nil)
	if err != nil {
		return nil, err
	}
	defer cl.close()

	var out struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(cl, maxBody)).Decode(&out); err != nil {
		return nil, cl.fail(KindServer, "모델 목록을 읽을 수 없음")
	}
	names := make([]string, 0, len(out.Data))
	for _, m := range out.Data {
		names = append(names, m.ID)
	}
	return names, nil
}

func body(p Provider, req Request, stream bool) map[string]any {
	b := map[string]any{"model": req.Model, "messages": req.Messages}
	if req.MaxTokens > 0 {
		b[p.MaxTokensField] = req.MaxTokens
	}
	if stream {
		b["stream"] = true
		if p.StreamUsage {
			b["stream_options"] = map[string]bool{"include_usage": true}
		}
	}
	return b
}

// completion은 한 번에 받은 답변과 답변 조각을 함께 읽는 모양이다.
type completion struct {
	Choices []struct {
		Message      struct{ Content content } `json:"message"`
		Delta        struct{ Content content } `json:"delta"`
		FinishReason string                    `json:"finish_reason"`
	} `json:"choices"`
	Usage *Usage  `json:"usage"`
	Error rawJSON `json:"error"`
}

// rawJSON은 null이면 비어 있는 채로 둔다.
type rawJSON []byte

func (r *rawJSON) UnmarshalJSON(b []byte) error {
	if string(b) != "null" {
		*r = append([]byte(nil), b...)
	}
	return nil
}

// content는 글자이거나 [{type, text}] 목록이다. 목록이면 글만 모으고 생각 과정은 버린다.
type content string

func (c *content) UnmarshalJSON(b []byte) error {
	if len(b) == 0 || b[0] != '[' {
		var s *string
		if err := json.Unmarshal(b, &s); err != nil {
			return err
		}
		if s != nil {
			*c = content(*s)
		}
		return nil
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(b, &parts); err != nil {
		return err
	}
	for _, part := range parts {
		if part.Type == "text" {
			*c += content(part.Text)
		}
	}
	return nil
}

var errWait = errors.New("AI 회사가 응답하지 않음")

// call은 진행 중인 요청 하나다. 읽을 때마다 기다리는 시간을 다시 센다.
type call struct {
	ctx      context.Context
	cancel   context.CancelCauseFunc
	timer    *time.Timer
	wait     time.Duration
	body     io.ReadCloser
	provider string
	key      string
	status   int
	started  bool
}

func (c *Client) do(ctx context.Context, p Provider, key, method, path string, payload any) (*call, error) {
	ctx, cancel := context.WithCancelCause(ctx)
	cl := &call{ctx: ctx, cancel: cancel, wait: c.wait, provider: p.ID, key: key}
	cl.timer = time.AfterFunc(c.wait, func() { cancel(errWait) })

	var reader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			cl.close()
			return nil, cl.fail(KindBadRequest, err.Error())
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.BaseURL, "/")+path, reader)
	if err != nil {
		cl.close()
		return nil, cl.fail(KindBadRequest, "연결 주소가 잘못됨")
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Authorization", "Bearer "+key)
	if path == "/models" {
		for name, value := range p.ModelsHeaders {
			req.Header.Set(name, value)
		}
	}

	resp, err := c.http.Do(req)
	if err != nil {
		e := cl.fail(KindServer, err.Error())
		cl.close()
		return nil, e
	}
	cl.body, cl.status = resp.Body, resp.StatusCode
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(cl, maxError))
		e := cl.fail(kindOf(resp.StatusCode, raw), string(raw))
		cl.close()
		return nil, e
	}
	return cl, nil
}

func (cl *call) Read(b []byte) (int, error) {
	n, err := cl.body.Read(b)
	if n > 0 {
		cl.timer.Reset(cl.wait)
	}
	return n, err
}

func (cl *call) close() {
	cl.timer.Stop()
	cl.cancel(nil)
	if cl.body != nil {
		cl.body.Close()
	}
}

// fail은 오류를 만든다. 기다리다 끊었거나 요청한 쪽이 멈췄으면 그 이유를 먼저 쓴다.
func (cl *call) fail(kind Kind, detail string) *Error {
	if cause := context.Cause(cl.ctx); errors.Is(cause, errWait) || errors.Is(cause, context.DeadlineExceeded) {
		kind, detail = KindTimeout, errWait.Error()
	} else if cause != nil {
		kind, detail = KindCanceled, "요청한 쪽이 멈춤"
	}
	if cl.key != "" { // AI 회사가 오류에 키를 그대로 담아 보내도 로그에 남지 않게 한다
		detail = strings.ReplaceAll(detail, cl.key, "[키]")
	}
	if r := []rune(detail); len(r) > 500 {
		detail = string(r[:500])
	}
	return &Error{Kind: kind, Provider: cl.provider, Status: cl.status, Started: cl.started, Detail: detail}
}

func kindOf(status int, raw []byte) Kind {
	text := strings.ToLower(string(raw))
	switch {
	case strings.Contains(text, "insufficient_quota"), status == http.StatusPaymentRequired:
		return KindNoCredit
	// Gemini와 Grok은 키가 틀려도 400을 줄 수 있어 내용을 함께 본다
	case status == http.StatusUnauthorized, status == http.StatusBadRequest && strings.Contains(text, "api key"):
		return KindBadKey
	case status == http.StatusForbidden, status == http.StatusNotFound:
		return KindNoAccess
	case status == http.StatusTooManyRequests:
		return KindRateLimited
	case status == http.StatusRequestTimeout, status == http.StatusGatewayTimeout:
		return KindTimeout
	case status >= 500:
		return KindServer
	case status >= 300 && status < 400:
		return KindServer
	}
	return KindBadRequest
}
