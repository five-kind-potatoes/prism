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

// <<는 2를 여러 번 곱한다는 뜻이다. 16 << 20은 16MB, 64 << 10은 64KB다.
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
// http는 실제로 인터넷 요청을 보내는 도구이고, wait는 기다리는 시간이다.
// 둘 다 소문자라서 이 폴더 밖에서는 바꿀 수 없다.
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
// 받는 것: ctx(요청이 취소됐는지 알려주는 신호), p(어느 회사), key(그 회사의 실제 키), req(보낼 질문)
// 돌려주는 것: 답변과 오류. 잘되면 오류가 nil(없음)이고, 실패하면 답변이 nil이다.
func (c *Client) Chat(ctx context.Context, p Provider, key string, req Request) (*Result, error) {
	// 1단계: AI 회사에 요청을 보낸다. 실제로 보내는 일은 아래쪽의 do가 한다.
	cl, err := c.do(ctx, p, key, http.MethodPost, "/chat/completions", body(p, req, false))
	if err != nil {
		return nil, err
	}
	// 이 함수가 어떻게 끝나든 연결을 꼭 닫는다.
	defer cl.close()

	// 2단계: 답변을 끝까지 읽는다. 너무 큰 답변이 와도 maxBody까지만 읽는다.
	raw, readErr := io.ReadAll(io.LimitReader(cl, maxBody))
	if readErr != nil {
		return nil, cl.fail(KindInterrupted, readErr.Error())
	}
	// 3단계: 받은 JSON을 completion 모양으로 바꾼다.
	var out completion
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, cl.fail(KindServer, "답변 형식을 읽을 수 없음")
	}
	// 4단계: 겉으로는 성공(200)인데 안에 오류가 들어 있거나 답변이 빈 경우를 걸러 낸다.
	if out.Error != nil {
		return nil, cl.fail(KindServer, string(out.Error))
	}
	if len(out.Choices) == 0 {
		return nil, cl.fail(KindServer, "답변이 비어 있음")
	}
	// 5단계: 우리가 쓸 것만 골라 돌려준다. 답변은 하나만 요청하므로 첫 번째([0])만 본다.
	first := out.Choices[0]
	return &Result{Content: string(first.Message.Content), FinishReason: first.FinishReason, Usage: out.Usage}, nil
}

// Stream은 답변을 조각마다 onText로 넘기고, 끝나면 전체 답변과 토큰 수를 돌려준다.
// 도중에 끊기면 그때까지 받은 답변과 오류를 함께 돌려준다. onText가 오류를 주면 멈춘다.
// 채팅 화면에 글자가 조금씩 나타나게 할 때 쓴다. Chat과 달리 답변이 한 줄씩 나뉘어 온다.
//
//	data: {"choices":[{"delta":{"content":"안녕"}}]}
//	data: {"choices":[{"delta":{"content":"하세요"}}]}
//	data: [DONE]
//
// onText func(string) error는 "글자를 받아 처리하는 함수"를 통째로 넘겨받는다는 뜻이다.
// 조각이 올 때마다 그 함수를 부른다. 화면으로 보내는 방법은 부르는 쪽이 정한다.
func (c *Client) Stream(ctx context.Context, p Provider, key string, req Request, onText func(string) error) (*Result, error) {
	cl, err := c.do(ctx, p, key, http.MethodPost, "/chat/completions", body(p, req, true))
	if err != nil {
		return nil, err
	}
	defer cl.close()

	// text에는 조각을 이어 붙인 전체 답변이, res에는 마지막에 돌려줄 결과가 담긴다.
	var text strings.Builder
	res := &Result{}
	// stop은 도중에 멈출 때 쓰는 작은 함수다. 그때까지 받은 답변과 멈춘 이유를 함께 돌려준다.
	// 여러 곳에서 똑같이 쓰려고 이름을 붙였다.
	stop := func(kind Kind, detail string) (*Result, error) {
		res.Content = text.String()
		return res, cl.fail(kind, detail)
	}

	// Scanner는 들어오는 내용을 한 줄씩 끊어 읽는 도구다. 다음 줄이 올 때까지 Scan에서 기다린다.
	lines := bufio.NewScanner(cl)
	lines.Buffer(make([]byte, 0, 64<<10), maxBody)
	for lines.Scan() {
		// 빈 줄과 ":"로 시작하는 줄(연결 유지용)은 건너뛴다
		// 줄 앞의 "data:"를 떼어 낸다. "data:"로 시작하지 않으면 ok가 false다. continue는 다음 줄로 넘어간다.
		data, ok := strings.CutPrefix(lines.Text(), "data:")
		if !ok {
			continue
		}
		data = strings.TrimSpace(data)
		if data == "" {
			continue
		}
		// "다 보냈다"는 표시다. 모은 답변을 돌려주고 정상으로 끝낸다.
		if data == "[DONE]" {
			res.Content = text.String()
			return res, nil
		}
		// 여기부터는 답변 조각 하나를 처리한다.
		var part completion
		if err := json.Unmarshal([]byte(data), &part); err != nil {
			return stop(KindInterrupted, "답변 조각의 형식을 읽을 수 없음")
		}
		if part.Error != nil {
			return stop(KindServer, string(part.Error))
		}
		// 토큰 수는 보통 마지막에 한 번 온다. 금액을 계산할 때 필요하다.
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
		// 새 글자가 있으면 모아 두고, 답변이 시작됐다고 표시한 뒤 onText로 넘긴다.
		// started가 true가 되면 이후에는 예비 모델로 바꾸지 않는다(errors.go의 CanFallback).
		if piece := string(choice.Delta.Content); piece != "" {
			text.WriteString(piece)
			cl.started = true
			if err := onText(piece); err != nil {
				return stop(KindCanceled, "답변을 받는 쪽이 멈춤")
			}
		}
	}
	// 여기까지 왔다면 [DONE] 없이 줄이 끝난 것이다. 읽다가 오류가 났는지부터 본다.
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
// 답변을 만들지 않고 목록만 물어본다. 키가 틀리면 여기서 bad_key 오류가 난다.
func (c *Client) Models(ctx context.Context, p Provider, key string) ([]string, error) {
	cl, err := c.do(ctx, p, key, http.MethodGet, "/models", nil)
	if err != nil {
		return nil, err
	}
	defer cl.close()

	// 필요한 칸이 id 하나뿐이라, 이 함수에서만 쓰는 작은 모양을 바로 만들었다.
	var out struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(cl, maxBody)).Decode(&out); err != nil {
		return nil, cl.fail(KindServer, "모델 목록을 읽을 수 없음")
	}
	// make는 빈 목록을 만들고, append는 목록 끝에 하나를 더한다.
	names := make([]string, 0, len(out.Data))
	for _, m := range out.Data {
		names = append(names, m.ID)
	}
	return names, nil
}

// body는 AI 회사에 보낼 내용을 만든다. 회사마다 다른 점은 여기서 catalog.json을 보고 맞춘다.
// map[string]any는 "이름표는 글자, 값은 아무거나"인 묶음이다(Python의 dict).
func body(p Provider, req Request, stream bool) map[string]any {
	b := map[string]any{"model": req.Model, "messages": req.Messages}
	if req.MaxTokens > 0 {
		// 칸 이름이 회사마다 달라서(max_tokens 또는 max_completion_tokens) 목록에 적힌 이름을 쓴다.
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
// 한 번에 받으면 Message에, 실시간으로 받으면 Delta에 글자가 들어 있다.
// 여기에 없는 칸은 회사가 보내도 무시한다.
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

// UnmarshalJSON이라는 메서드를 만들어 두면, JSON을 읽을 때 Go가 기본 방법 대신 이것을 쓴다.
func (r *rawJSON) UnmarshalJSON(b []byte) error {
	if string(b) != "null" {
		*r = append([]byte(nil), b...)
	}
	return nil
}

// content는 글자이거나 [{type, text}] 목록이다. 목록이면 글만 모으고 생각 과정은 버린다.
type content string

// 대부분은 "안녕"처럼 글자로 주지만, 일부 회사는 [{"type":"text","text":"안녕"}]처럼 목록으로 준다.
func (c *content) UnmarshalJSON(b []byte) error {
	// 첫 글자가 [가 아니면 보통 글자다. 글자 대신 null이 와도 빈 답변으로 둔다.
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
	// 여기부터는 목록으로 온 경우다.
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

// "너무 오래 기다렸다"는 표시다. 아래 fail에서 끊긴 이유를 가려낼 때 쓴다.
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

// do는 Chat, Stream, Models가 함께 쓰는 "보내기" 부분이다.
// 성공하면 아직 내용을 읽지 않은 연결(call)을 돌려주고, 실패하면 오류만 돌려준다.
func (c *Client) do(ctx context.Context, p Provider, key, method, path string, payload any) (*call, error) {
	// 취소할 수 있는 신호를 만들고 타이머를 건다. wait 시간이 지나면 타이머가 요청을 취소한다.
	ctx, cancel := context.WithCancelCause(ctx)
	cl := &call{ctx: ctx, cancel: cancel, wait: c.wait, provider: p.ID, key: key}
	cl.timer = time.AfterFunc(c.wait, func() { cancel(errWait) })

	// 보낼 내용이 있으면 JSON 글자로 바꾼다(Marshal은 Unmarshal의 반대다).
	var reader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			cl.close()
			return nil, cl.fail(KindBadRequest, err.Error())
		}
		reader = bytes.NewReader(raw)
	}
	// 주소를 붙여 요청을 만든다. 예: https://api.openai.com/v1 + /chat/completions
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.BaseURL, "/")+path, reader)
	if err != nil {
		cl.close()
		return nil, cl.fail(KindBadRequest, "연결 주소가 잘못됨")
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// 키는 주소나 내용이 아니라 헤더(요청에 붙이는 꼬리표)에 넣는다.
	req.Header.Set("Authorization", "Bearer "+key)
	if path == "/models" {
		for name, value := range p.ModelsHeaders {
			req.Header.Set(name, value)
		}
	}

	// 여기서 실제로 보낸다. err는 아예 연결되지 않았다는 뜻이다.
	// 틀린 키처럼 회사가 거절한 경우는 err가 아니라 아래의 StatusCode로 알 수 있다.
	resp, err := c.http.Do(req)
	if err != nil {
		e := cl.fail(KindServer, err.Error())
		cl.close()
		return nil, e
	}
	cl.body, cl.status = resp.Body, resp.StatusCode
	// 200(성공)이 아니면 회사가 보낸 오류 내용을 읽어 우리 오류 이름으로 바꾼다.
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(cl, maxError))
		e := cl.fail(kindOf(resp.StatusCode, raw), string(raw))
		cl.close()
		return nil, e
	}
	return cl, nil
}

// 조금이라도 받으면(n > 0) 타이머를 처음부터 다시 센다. 그래서 답변이 길어도 계속 오는 동안은 끊지 않는다.
func (cl *call) Read(b []byte) (int, error) {
	n, err := cl.body.Read(b)
	if n > 0 {
		cl.timer.Reset(cl.wait)
	}
	return n, err
}

// 타이머를 끄고 연결을 닫는 뒷정리다.
func (cl *call) close() {
	cl.timer.Stop()
	cl.cancel(nil)
	if cl.body != nil {
		cl.body.Close()
	}
}

// fail은 오류를 만든다. 기다리다 끊었거나 요청한 쪽이 멈췄으면 그 이유를 먼저 쓴다.
func (cl *call) fail(kind Kind, detail string) *Error {
	// 요청이 취소됐다면 그 이유를 본다. 우리 타이머가 끊었으면 "응답 없음", 아니면 "요청한 쪽이 멈춤"이다.
	if cause := context.Cause(cl.ctx); errors.Is(cause, errWait) || errors.Is(cause, context.DeadlineExceeded) {
		kind, detail = KindTimeout, errWait.Error()
	} else if cause != nil {
		kind, detail = KindCanceled, "요청한 쪽이 멈춤"
	}
	if cl.key != "" { // AI 회사가 오류에 키를 그대로 담아 보내도 로그에 남지 않게 한다
		detail = strings.ReplaceAll(detail, cl.key, "[키]")
	}
	// 로그가 너무 길어지지 않게 500자까지만 남긴다. rune은 글자 하나이고, 한글이 중간에 깨지지 않게 해 준다.
	if r := []rune(detail); len(r) > 500 {
		detail = string(r[:500])
	}
	return &Error{Kind: kind, Provider: cl.provider, Status: cl.status, Started: cl.started, Detail: detail}
}

// 회사가 준 상태 번호와 내용을 보고 우리 오류 이름을 고른다. 위에서부터 보고 처음 맞는 것을 쓴다.
// 401은 키 틀림, 402는 돈 부족, 403과 404는 권한이나 모델 없음, 429는 요청 몰림, 500 이상은 회사 서버 오류다.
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
