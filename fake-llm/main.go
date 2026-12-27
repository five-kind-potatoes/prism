// 테스트용 가짜 LLM. OpenAI와 같은 형식으로 정해진 답변을 보낸다.
//
// 질문에 아래 표시를 넣으면 문제 상황을 흉내 낸다.
//
//	[오류]      500 오류
//	[한도초과]  429 오류
//	[지연]      3초 뒤에 답변
//	[끊김]      스트리밍 답변을 도중에 끊음
package main

import (
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

type request struct {
	Model    string `json:"model"`
	Messages []struct {
		Content any `json:"content"`
	} `json:"messages"`
	Stream        bool `json:"stream"`
	StreamOptions struct {
		IncludeUsage bool `json:"include_usage"`
	} `json:"stream_options"`
}

type object = map[string]any

func main() {
	http.HandleFunc("POST /v1/chat/completions", chat)
	log.Println("fake-llm 시작: 8000번 포트")
	log.Fatal(http.ListenAndServe(":8000", nil))
}

func chat(w http.ResponseWriter, r *http.Request) {
	var req request
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil || len(req.Messages) == 0 {
		sendError(w, http.StatusBadRequest, "요청 형식이 올바르지 않습니다")
		return
	}
	question, _ := req.Messages[len(req.Messages)-1].Content.(string)

	switch {
	case strings.Contains(question, "[오류]"):
		sendError(w, http.StatusInternalServerError, "가짜 서버 오류")
		return
	case strings.Contains(question, "[한도초과]"):
		w.Header().Set("Retry-After", "1")
		sendError(w, http.StatusTooManyRequests, "가짜 한도 초과")
		return
	case strings.Contains(question, "[지연]"):
		time.Sleep(3 * time.Second)
	}

	answer := "가짜 LLM의 답변입니다. 받은 질문은 다음과 같습니다: " + question
	// 실제 토큰 대신 글자 수를 쓴다. 같은 질문이면 항상 같은 값이 나온다
	input, output := utf8.RuneCountInString(question), utf8.RuneCountInString(answer)
	usage := object{"prompt_tokens": input, "completion_tokens": output, "total_tokens": input + output}

	if !req.Stream {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(object{
			"id": "chatcmpl-fake", "object": "chat.completion", "created": time.Now().Unix(), "model": req.Model,
			"choices": []object{{"index": 0, "message": object{"role": "assistant", "content": answer}, "finish_reason": "stop"}},
			"usage":   usage,
		})
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	send := func(choices []object, usage any) {
		data, _ := json.Marshal(object{
			"id": "chatcmpl-fake", "object": "chat.completion.chunk", "created": time.Now().Unix(), "model": req.Model,
			"choices": choices, "usage": usage,
		})
		fmt.Fprintf(w, "data: %s\n\n", data)
		w.(http.Flusher).Flush()
	}
	send([]object{{"index": 0, "delta": object{"role": "assistant", "content": ""}, "finish_reason": nil}}, nil)
	for i, word := range strings.SplitAfter(answer, " ") {
		if i == 3 && strings.Contains(question, "[끊김]") {
			panic(http.ErrAbortHandler) // 연결을 갑자기 끊는다
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(100 * time.Millisecond):
		}
		send([]object{{"index": 0, "delta": object{"content": word}, "finish_reason": nil}}, nil)
	}
	send([]object{{"index": 0, "delta": object{}, "finish_reason": "stop"}}, nil)
	if req.StreamOptions.IncludeUsage {
		send([]object{}, usage)
	}
	fmt.Fprint(w, "data: [DONE]\n\n")
}

func sendError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(object{"error": object{"message": message, "type": "fake_error", "param": nil, "code": nil}})
}
