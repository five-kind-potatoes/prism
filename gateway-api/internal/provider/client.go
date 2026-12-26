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

// 16 << 20은 16MB, 64 << 10은 64KB다.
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
// http로 요청을 보내고, wait만큼 응답을 기다린다.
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
// ctx는 취소 신호, p는 부를 회사, key는 그 회사의 실제 키, req는 보낼 질문이다.
// 성공하면 오류 자리가 nil이고, 실패하면 답변 자리가 nil이다.
func (c *Client) Chat(ctx context.Context, p Provider, key string, req Request) (*Result, error) {
	// 1단계: 요청 보내기. 자세한 내용은 아래 do에 있다.
	cl, err := c.do(ctx, p, key, http.MethodPost, "/chat/completions", body(p, req, false))
	if err != nil {
		return nil, err
	}
	// 중간에 오류로 끝나도 연결은 닫는다.
	defer cl.close()

	// 2단계: 답변 읽기. 아무리 커도 maxBody까지만 읽는다.
	raw, readErr := io.ReadAll(io.LimitReader(cl, maxBody))
	if readErr != nil {
		return nil, cl.fail(KindInterrupted, readErr.Error())
	}
	// 3단계: 받은 JSON을 completion에 옮겨 담기.
	var out completion
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, cl.fail(KindServer, "답변 형식을 읽을 수 없음")
	}
	// 4단계: 상태는 200인데 내용이 오류이거나 비어 있는 답변 거르기.
	if out.Error != nil {
		return nil, cl.fail(KindServer, string(out.Error))
	}
	if len(out.Choices) == 0 {
		return nil, cl.fail(KindServer, "답변이 비어 있음")
	}
	// 5단계: 필요한 값만 골라 돌려주기. 답변을 하나만 요청하니 [0]만 본다.
	first := out.Choices[0]
	return &Result{Content: string(first.Message.Content), FinishReason: first.FinishReason, Usage: out.Usage}, nil
}

// Stream은 답변을 조각마다 onText로 넘기고, 끝나면 전체 답변과 토큰 수를 돌려준다.
// 도중에 끊기면 그때까지 받은 답변과 오류를 함께 돌려준다. onText가 오류를 주면 멈춘다.
// 채팅 화면에서 글자가 조금씩 뜨게 할 때 쓴다. AI 회사는 답변을 이렇게 나눠 보낸다.
//
//	data: {"choices":[{"delta":{"content":"안녕"}}]}
//	data: {"choices":[{"delta":{"content":"하세요"}}]}
//	data: [DONE]
//
// onText 자리에는 함수를 넣는다. 조각이 올 때마다 그 함수를 부르므로
// 화면에 어떻게 보낼지는 Stream을 쓰는 쪽에서 정하면 된다.
func (c *Client) Stream(ctx context.Context, p Provider, key string, req Request, onText func(string) error) (*Result, error) {
	cl, err := c.do(ctx, p, key, http.MethodPost, "/chat/completions", body(p, req, true))
	if err != nil {
		return nil, err
	}
	defer cl.close()

	// text에 조각을 이어 붙이고, 끝나면 res에 담아 돌려준다.
	var text strings.Builder
	res := &Result{}
	// 도중에 멈출 때 쓴다. 그때까지 받은 답변과 멈춘 이유를 같이 돌려준다.
	stop := func(kind Kind, detail string) (*Result, error) {
		res.Content = text.String()
		return res, cl.fail(kind, detail)
	}

	// 한 줄씩 읽는다. 다음 줄이 올 때까지 Scan에서 기다린다.
	lines := bufio.NewScanner(cl)
	lines.Buffer(make([]byte, 0, 64<<10), maxBody)
	for lines.Scan() {
		// 빈 줄과 ":"로 시작하는 줄(연결 유지용)은 건너뛴다
		// CutPrefix는 줄 앞의 "data:"를 떼어 낸다. 그렇게 시작하지 않는 줄이면 ok가 false다.
		data, ok := strings.CutPrefix(lines.Text(), "data:")
		if !ok {
			continue
		}
		data = strings.TrimSpace(data)
		if data == "" {
			continue
		}
		// 다 보냈다는 표시. 여기서 정상으로 끝난다.
		if data == "[DONE]" {
			res.Content = text.String()
			return res, nil
		}
		// 답변 조각 하나를 읽는다.
		var part completion
		if err := json.Unmarshal([]byte(data), &part); err != nil {
			return stop(KindInterrupted, "답변 조각의 형식을 읽을 수 없음")
		}
		if part.Error != nil {
			return stop(KindServer, string(part.Error))
		}
		// 토큰 수는 보통 마지막에 한 번 온다. 금액 계산에 쓴다.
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
		// 새 글자가 있으면 모아 두고 onText로도 넘긴다.
		// started를 켜 두면 이 뒤로는 예비 모델로 바꾸지 않는다(errors.go의 CanFallback).
		if piece := string(choice.Delta.Content); piece != "" {
			text.WriteString(piece)
			cl.started = true
			if err := onText(piece); err != nil {
				return stop(KindCanceled, "답변을 받는 쪽이 멈춤")
			}
		}
	}
	// [DONE]을 못 받고 끝났다. 읽다가 오류가 났는지부터 본다.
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
// 키가 틀리면 bad_key 오류가 난다. NoModelList인 회사는 쓸 수 없어 Chat으로 짧게 물어 확인한다.
func (c *Client) Models(ctx context.Context, p Provider, key string) ([]string, error) {
	cl, err := c.do(ctx, p, key, http.MethodGet, "/models", nil)
	if err != nil {
		return nil, err
	}
	defer cl.close()

	// id만 있으면 돼서 이 함수 안에서 쓸 자료형을 바로 만들었다.
	var out struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(cl, maxBody)).Decode(&out); err != nil {
		return nil, cl.fail(KindServer, "모델 목록을 읽을 수 없음")
	}
	// make로 빈 목록을 만들고 append로 하나씩 더한다.
	names := make([]string, 0, len(out.Data))
	for _, m := range out.Data {
		names = append(names, m.ID)
	}
	return names, nil
}

// body는 AI 회사에 보낼 내용을 만든다. 회사마다 다른 점은 여기서 catalog.json을 보고 맞춘다.
// map[string]any는 값에 아무 타입이나 넣는 dict다.
func body(p Provider, req Request, stream bool) map[string]any {
	b := map[string]any{"model": req.Model, "messages": req.Messages}
	if req.MaxTokens > 0 {
		// 칸 이름이 max_tokens인 회사도 있고 max_completion_tokens인 회사도 있다.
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

// UnmarshalJSON 메서드가 있으면 Go가 JSON을 읽을 때 이걸 대신 부른다.
func (r *rawJSON) UnmarshalJSON(b []byte) error {
	if string(b) != "null" {
		*r = append([]byte(nil), b...)
	}
	return nil
}

// content는 글자이거나 [{type, text}] 목록이다. 목록이면 글만 모으고 생각 과정은 버린다.
type content string

// 대부분 "안녕"처럼 오는데 [{"type":"text","text":"안녕"}]처럼 목록으로 주는 곳도 있다.
func (c *content) UnmarshalJSON(b []byte) error {
	// [로 시작하지 않으면 그냥 문자열이다. null이 오면 빈 답변으로 둔다.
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
	// 목록으로 온 경우.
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

// 오래 기다리다 끊었다는 표시. 아래 fail에서 이유를 가릴 때 쓴다.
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

// do는 요청을 보낸다. Chat, Stream, Models가 모두 이걸 쓴다.
// 성공하면 연결(call)을 돌려주고 내용은 부른 쪽에서 읽는다.
func (c *Client) do(ctx context.Context, p Provider, key, method, path string, payload any) (*call, error) {
	// wait만큼 지나도 소식이 없으면 타이머가 요청을 취소한다.
	ctx, cancel := context.WithCancelCause(ctx)
	cl := &call{ctx: ctx, cancel: cancel, wait: c.wait, provider: p.ID, key: key}
	cl.timer = time.AfterFunc(c.wait, func() { cancel(errWait) })

	// 보낼 내용이 있으면 JSON으로 바꾼다. Marshal은 Unmarshal의 반대다.
	var reader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			cl.close()
			return nil, cl.fail(KindBadRequest, err.Error())
		}
		reader = bytes.NewReader(raw)
	}
	// 주소 예: https://api.openai.com/v1 + /chat/completions
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(p.BaseURL, "/")+path, reader)
	if err != nil {
		cl.close()
		return nil, cl.fail(KindBadRequest, "연결 주소가 잘못됨")
	}
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// 키는 헤더에 넣어 보낸다.
	req.Header.Set("Authorization", "Bearer "+key)
	if path == "/models" {
		for name, value := range p.ModelsHeaders {
			req.Header.Set(name, value)
		}
	}

	// 요청이 나가는 줄. 연결조차 안 되면 err가 온다.
	// 키가 틀려 거절당한 경우는 err 없이 아래 StatusCode에 401 같은 번호가 온다.
	resp, err := c.http.Do(req)
	if err != nil {
		e := cl.fail(KindServer, err.Error())
		cl.close()
		return nil, e
	}
	cl.body, cl.status = resp.Body, resp.StatusCode
	// 200이 아니면 오류 내용을 읽어 우리 쪽 이름으로 바꾼다.
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(cl, maxError))
		e := cl.fail(kindOf(resp.StatusCode, raw), string(raw))
		cl.close()
		return nil, e
	}
	return cl, nil
}

// 조금이라도 받으면 타이머를 다시 센다. 답변이 길어도 계속 오는 동안은 끊기지 않는다.
func (cl *call) Read(b []byte) (int, error) {
	n, err := cl.body.Read(b)
	if n > 0 {
		cl.timer.Reset(cl.wait)
	}
	return n, err
}

// 타이머를 끄고 연결을 닫는다.
func (cl *call) close() {
	cl.timer.Stop()
	cl.cancel(nil)
	if cl.body != nil {
		cl.body.Close()
	}
}

// fail은 오류를 만든다. 기다리다 끊었거나 요청한 쪽이 멈췄으면 그 이유를 먼저 쓴다.
func (cl *call) fail(kind Kind, detail string) *Error {
	// 취소된 요청이면 누가 끊었는지 본다. 타이머가 끊었으면 응답 없음으로, 그 밖에는 요청한 쪽이 멈춘 것으로 적는다.
	if cause := context.Cause(cl.ctx); errors.Is(cause, errWait) || errors.Is(cause, context.DeadlineExceeded) {
		kind, detail = KindTimeout, errWait.Error()
	} else if cause != nil {
		kind, detail = KindCanceled, "요청한 쪽이 멈춤"
	}
	if cl.key != "" { // AI 회사가 오류에 키를 그대로 담아 보내도 로그에 남지 않게 한다
		detail = strings.ReplaceAll(detail, cl.key, "[키]")
	}
	// 로그에는 500자까지만 남긴다. rune으로 세야 한글이 중간에 깨지지 않는다.
	if r := []rune(detail); len(r) > 500 {
		detail = string(r[:500])
	}
	return &Error{Kind: kind, Provider: cl.provider, Status: cl.status, Started: cl.started, Detail: detail}
}

// kindOf는 상태 번호와 내용을 보고 오류 이름을 고른다. 위에서부터 처음 맞는 것을 쓴다.
// 401 키 틀림, 402 돈 부족, 403과 404 권한이나 모델 없음, 429 요청 몰림, 500 이상 회사 서버 오류.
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
