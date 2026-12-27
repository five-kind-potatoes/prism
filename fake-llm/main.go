// 테스트용 가짜 LLM. 정해진 답변을 OpenAI 형식(openai.go)과 Claude 형식(claude.go)으로 보낸다.
//
// 질문에 아래 표시를 넣으면 특정 상황을 흉내 낸다. 두 형식에서 똑같이 동작한다.
//
//	[오류]      500 오류
//	[한도초과]  429 오류
//	[지연]      3초 뒤에 답변
//	[끊김]      스트리밍 답변을 도중에 끊음
//	[도구]      요청에 담긴 도구를 모두 호출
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

type object = map[string]any

func main() {
	http.HandleFunc("POST /v1/chat/completions", openAIChat)
	http.HandleFunc("POST /v1/messages", claudeChat)
	log.Println("fake-llm 시작: 8000번 포트")
	log.Fatal(http.ListenAndServe(":8000", nil))
}

// sendError는 형식에 맞는 오류를 보내는 함수다.
type sendError func(w http.ResponseWriter, status int, message string)

// simulate는 질문에 담긴 표시대로 오류나 지연을 흉내 낸다. 이미 응답했으면 true를 돌려준다.
func simulate(w http.ResponseWriter, question string, fail sendError) bool {
	switch {
	case strings.Contains(question, "[오류]"):
		fail(w, http.StatusInternalServerError, "가짜 서버 오류")
		return true
	case strings.Contains(question, "[한도초과]"):
		w.Header().Set("Retry-After", "1")
		fail(w, http.StatusTooManyRequests, "가짜 한도 초과")
		return true
	case strings.Contains(question, "[지연]"):
		time.Sleep(3 * time.Second)
	}
	return false
}

// answerTo는 정해진 답변을 만든다. results는 서비스가 보낸 도구 실행 결과다.
func answerTo(question string, results []string) string {
	if len(results) > 0 {
		return "도구 실행 결과를 받았습니다: " + strings.Join(results, ", ")
	}
	return "가짜 LLM의 답변입니다. 받은 질문은 다음과 같습니다: " + question
}

// toolArguments는 도구를 호출할 때 쓰는 정해진 인자다. 스트리밍에서는 두 조각으로 나눠 보낸다.
var toolArguments = []string{`{"employee":`, `"kim"}`}

// tokens는 실제 토큰 대신 글자 수를 센다. 같은 내용이면 항상 같은 값이 나온다.
func tokens(text string) int { return utf8.RuneCountInString(text) }

// streamWords는 답변을 0.1초마다 한 단어씩 보낸다. [끊김]이면 도중에 연결을 끊는다.
func streamWords(r *http.Request, question, answer string, send func(word string)) {
	for i, word := range strings.SplitAfter(answer, " ") {
		if i == 3 && strings.Contains(question, "[끊김]") {
			panic(http.ErrAbortHandler)
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(100 * time.Millisecond):
		}
		send(word)
	}
}

// textOf는 문자열 또는 조각 목록으로 온 내용에서 글자만 모은다.
func textOf(content any) string {
	if text, ok := content.(string); ok {
		return text
	}
	var all strings.Builder
	parts, _ := content.([]any)
	for _, part := range parts {
		if p, ok := part.(object); ok {
			text, _ := p["text"].(string)
			all.WriteString(text)
		}
	}
	return all.String()
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}

func writeEvent(w http.ResponseWriter, name string, body any) {
	data, _ := json.Marshal(body)
	if name != "" {
		fmt.Fprintf(w, "event: %s\n", name)
	}
	fmt.Fprintf(w, "data: %s\n\n", data)
	w.(http.Flusher).Flush()
}
