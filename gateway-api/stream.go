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

// relayStream은 답변 조각을 받는 즉시 하나씩 전달한다.
// 조각은 "data: {JSON}" 한 줄로 오고, 마지막에 "data: [DONE]"이 온다.
func (e *requestLog) relayStream(ctx context.Context, w http.ResponseWriter, r *http.Request, body io.Reader, wantUsage bool, start time.Time) {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	e.Status = http.StatusOK

	out := http.NewResponseController(w)
	send := func(data []byte) bool {
		_, err := fmt.Fprintf(w, "data: %s\n\n", data)
		return err == nil && out.Flush() == nil // Flush를 해야 모아 두지 않고 바로 보낸다
	}

	lines := bufio.NewScanner(body)
	lines.Buffer(make([]byte, 64<<10), 10<<20) // 한 줄은 최대 10MB
	for lines.Scan() {
		data, ok := bytes.CutPrefix(lines.Bytes(), []byte("data:"))
		if !ok {
			continue // 조각 사이의 빈 줄 등
		}
		data = bytes.TrimSpace(data)
		if string(data) == "[DONE]" {
			if !send(data) {
				e.ErrorCode = "client_disconnected"
			}
			return
		}

		var c chunk
		if err := json.Unmarshal(data, &c); err != nil {
			break // 아래에서 중단된 것으로 처리한다
		}
		if c.Usage != nil {
			e.Usage = c.Usage
			if len(c.Choices) == 0 && !wantUsage {
				continue // Prism이 비용 기록용으로 요청한 조각이라 서비스에는 보내지 않는다
			}
		}
		if e.FirstTokenMS == nil && c.hasContent() {
			ms := time.Since(start).Milliseconds()
			e.FirstTokenMS = &ms
		}
		// 3단계의 마스킹 복원은 여기서 조각을 보내기 전에 처리한다
		if !send(data) {
			e.ErrorCode = "client_disconnected"
			return
		}
		if len(c.Error) > 0 && string(c.Error) != "null" {
			e.ErrorCode = "provider_error"
			return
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
