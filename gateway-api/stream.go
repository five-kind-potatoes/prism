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
// 조각은 "data: {JSON}" 한 줄로 오고, 마지막에 "data: [DONE]"이 온다.
func (e *requestLog) relayStream(ctx context.Context, w http.ResponseWriter, r *http.Request, body io.Reader, translate, restore func([]byte) ([][]byte, error), wantUsage bool, start time.Time) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	e.Status = http.StatusOK

	out := http.NewResponseController(w)
	send := func(data []byte) bool {
		_, err := fmt.Fprintf(w, "data: %s\n\n", data)
		return err == nil && out.Flush() == nil // Flush를 해야 모아 두지 않고 바로 보낸다
	}

	// relay는 OpenAI 조각 하나를 처리한다. 답변이 끝났으면 done이 true다
	relay := func(data []byte) (done bool, err error) {
		if string(data) == "[DONE]" {
			if !send(data) {
				e.ErrorCode = "client_disconnected"
			}
			return true, nil
		}
		var c chunk
		if err := json.Unmarshal(data, &c); err != nil {
			return false, err
		}
		if len(c.Error) > 0 && string(c.Error) != "null" {
			e.ErrorCode = "provider_error"
			data, _ = json.Marshal(errorBody("server_error", e.ErrorCode, "LLM 공급사에서 오류가 발생했습니다"))
			send(data)
			return true, nil
		}
		if c.Usage != nil {
			e.Usage = c.Usage
			if len(c.Choices) == 0 && !wantUsage {
				return false, nil // Prism이 비용 기록용으로 요청한 조각이라 서비스에는 보내지 않는다
			}
		}
		if e.FirstTokenMS == nil && c.hasContent() {
			ms := time.Since(start).Milliseconds()
			e.FirstTokenMS = &ms
		}
		restored, err := restore(data)
		if err != nil {
			return false, err
		}
		for _, piece := range restored {
			if !send(piece) {
				e.ErrorCode = "client_disconnected"
				return true, nil
			}
		}
		return false, nil
	}

	lines := bufio.NewScanner(body)
	lines.Buffer(make([]byte, 64<<10), 10<<20) // 한 줄은 최대 10MB
	for lines.Scan() {
		data, ok := bytes.CutPrefix(lines.Bytes(), []byte("data:"))
		if !ok {
			continue // 조각 사이의 빈 줄 등
		}
		pieces, err := translate(bytes.TrimSpace(data))
		for _, piece := range pieces {
			done, relayErr := relay(piece)
			if done {
				return
			}
			err = errors.Join(err, relayErr)
		}
		if err != nil {
			log.Printf("답변 조각 형식 오류: id=%s provider=%s: %v", e.ID, e.Model.Provider, err)
			break // 아래에서 중단된 것으로 처리한다
		}
	}

	// [DONE] 없이 끝났다. 이미 200을 보냈으므로 오류를 조각으로 알린다
	if r.Context().Err() != nil {
		e.ErrorCode = "client_disconnected"
		return
	}
	e.ErrorCode = "stream_interrupted"
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		e.ErrorCode = "provider_timeout"
	}
	log.Printf("답변 도중 끊김: id=%s provider=%s code=%s", e.ID, e.Model.Provider, e.ErrorCode)
	data, _ := json.Marshal(errorBody("server_error", e.ErrorCode, "답변이 도중에 끊겼습니다"))
	send(data)
}
