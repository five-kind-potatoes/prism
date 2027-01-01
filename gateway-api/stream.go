package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"time"
)

// chunk는 나눠서 오는 답변 한 조각에서 Prism이 확인하는 부분이다.
type chunk struct {
	Choices []struct {
		Delta struct {
			Content   string            `json:"content"`
			Refusal   string            `json:"refusal"`
			ToolCalls []json.RawMessage `json:"tool_calls"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *usage          `json:"usage"`
	Error json.RawMessage `json:"error"`
}

func (c chunk) hasContent() bool {
	for _, choice := range c.Choices {
		if d := choice.Delta; d.Content != "" || d.Refusal != "" || len(d.ToolCalls) > 0 {
			return true
		}
	}
	return false
}

// passThrough는 조각을 그대로 전달한다. OpenAI는 서비스가 쓰는 형식과 같기 때문이다.
func passThrough(data []byte) ([][]byte, error) { return [][]byte{data}, nil }

// relayStream은 답변 조각을 받는 즉시 하나씩 전달한다. translate는 공급사의 조각을 OpenAI 조각으로 바꾸고,
// restore는 가린 번호를 되돌린다. 이름표가 나뉘어 오면 완성될 때까지 보관하므로 조각 수가 달라질 수 있다.
// 첫 글자가 오기 전의 조각은 모아 둔다. 그래야 실패했을 때 서비스 모르게 대체 API로 보낼 수 있다.
// inTime은 첫 글자가 제한 시간 안에 왔는지 알려준다.
func (c *conversation) relayStream(ctx context.Context, m model, body io.Reader, translate, restore func([]byte) ([][]byte, error), inTime func() bool) *failure {
	begun := false // 이번 호출의 답변을 보내기 시작했는지
	var early [][]byte

	send := func(pieces [][]byte) bool {
		for _, piece := range pieces {
			if !c.send(piece) {
				return false
			}
		}
		return true
	}
	clientGone := &failure{code: "client_disconnected", charged: true}
	broken := func(code, message string) *failure {
		f := &failure{status: http.StatusBadGateway, code: code, message: message, next: tryAgain, down: true, charged: true}
		if begun {
			f.next = tryOther // 이미 보낸 글이 있으므로 다른 API로 처음부터 다시 만든다
		}
		return f
	}

	// relay는 OpenAI 조각 하나를 처리한다. 답변이 끝났으면 done이 true다
	relay := func(data []byte) (done bool, failed *failure, err error) {
		last := string(data) == "[DONE]"
		pieces := [][]byte{data}
		if !last {
			var part chunk
			if err := json.Unmarshal(data, &part); err != nil {
				return false, nil, err
			}
			if len(part.Error) > 0 && string(part.Error) != "null" {
				return true, broken("provider_error", "LLM 공급사에서 오류가 발생했습니다"), nil
			}
			c.partial.seeText(part)
			c.reuse.seeChunk(part)
			if part.Usage != nil {
				c.entry.Usage = part.Usage
				if len(part.Choices) == 0 && !c.req.WantUsage {
					return false, nil, nil // Prism이 비용 기록용으로 요청한 조각이라 서비스에는 보내지 않는다
				}
			}
			if pieces, err = restore(data); err != nil {
				return false, nil, err
			}
			if !begun && !part.hasContent() {
				early = append(early, pieces...)
				return false, nil, nil
			}
			if c.entry.FirstTokenMS == nil && part.hasContent() {
				ms := time.Since(c.start).Milliseconds()
				c.entry.FirstTokenMS = &ms
			}
		}
		if !begun {
			if !inTime() {
				return true, c.callFailure(ctx, m, errTooSlow, true), nil
			}
			begun = true
			if !c.open() || !send(early) {
				return true, clientGone, nil
			}
		}
		if !send(pieces) {
			return true, clientGone, nil
		}
		return last, nil, nil
	}

	lines := bufio.NewScanner(body)
	lines.Buffer(make([]byte, 64<<10), 10<<20) // 한 줄은 최대 10MB
	for lines.Scan() {
		data, ok := bytes.CutPrefix(lines.Bytes(), []byte("data:"))
		if !ok {
			continue // 조각 사이의 빈 줄 등
		}
		c.partial.seeRaw(data)
		pieces, err := translate(bytes.TrimSpace(data))
		for _, piece := range pieces {
			done, failed, relayErr := relay(piece)
			if done {
				return failed
			}
			err = errors.Join(err, relayErr)
		}
		if err != nil {
			log.Printf("답변 조각 형식 오류: id=%s provider=%s: %v", c.entry.ID, m.Provider, err)
			break // 아래에서 중단된 것으로 처리한다
		}
	}

	// [DONE] 없이 끝났다
	if ctx.Err() != nil {
		return c.callFailure(ctx, m, ctx.Err(), true)
	}
	log.Printf("답변 도중 끊김: id=%s provider=%s", c.entry.ID, m.Provider)
	return broken("stream_interrupted", "답변이 도중에 끊겼습니다")
}

// open은 스트리밍 답변을 시작한다. 이미 보낸 답변이 끊겨 다시 시작하는 것이면 재시작 신호를 보낸다.
// 서비스는 신호를 받으면 지금까지 받은 글과 도구 호출을 지워야 한다.
func (c *conversation) open() bool {
	if c.opened {
		if !c.restarts {
			return true
		}
		c.restarts = false
		data, _ := json.Marshal(object{
			"id": c.entry.ID, "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": c.entry.Model.Name,
			"choices": []object{}, "prism": object{"event": "restart"},
		})
		return c.send(data)
	}
	c.opened = true
	c.entry.Status = http.StatusOK
	c.w.Header().Set("Content-Type", "text/event-stream")
	c.w.Header().Set("Cache-Control", "no-cache")
	c.w.WriteHeader(http.StatusOK)
	return true
}

// send는 조각 하나를 바로 보낸다.
func (c *conversation) send(data []byte) bool {
	_, err := fmt.Fprintf(c.w, "data: %s\n\n", data)
	return err == nil && http.NewResponseController(c.w).Flush() == nil // Flush를 해야 모아 두지 않고 바로 보낸다
}
