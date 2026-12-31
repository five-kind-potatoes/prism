// 테스트용 가짜 LLM. 정해진 답변을 OpenAI 형식(openai.go)과 Claude 형식(claude.go)으로 보낸다.
//
// 질문에 아래 표시를 넣으면 특정 상황을 흉내 낸다. 두 형식에서 똑같이 동작한다.
//
//	[오류]      500 오류
//	[한도초과]  429 오류
//	[지연]      3초 뒤에 답변
//	[끊김]      스트리밍 답변을 도중에 끊음
//	[OpenAI끊김]  OpenAI 형식의 스트리밍 답변만 도중에 끊음. 재시작 신호를 확인할 때 쓴다
//	[도구]      요청에 담긴 도구를 모두 호출. 질문에 [전화번호_1] 같은 이름표가 있으면 인자에 넣음
//	[조각]      스트리밍 답변을 두 글자씩 보냄
//
// POST /break/모델이름은 그 모델을 고장 내 모든 요청에 500을 보내고, POST /fix/모델이름은 고친다.
// GET /received는 최근에 받은 요청을 그대로 보여준다. Prism이 번호를 가렸는지 확인할 때 쓴다.
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

type object = map[string]any

func main() {
	http.HandleFunc("POST /v1/chat/completions", remember(openAIChat))
	http.HandleFunc("POST /v1/messages", remember(claudeChat))
	http.HandleFunc("POST /v1/messages/count_tokens", remember(claudeCountTokens))
	http.HandleFunc("POST /v1/responses", remember(openAIResponses))
	http.HandleFunc("POST /v1/models/{spec}", remember(geminiChat))
	http.HandleFunc("POST /v1beta/models/{spec}", remember(geminiChat))
	http.HandleFunc("GET /received", showReceived)
	http.HandleFunc("POST /break/{model}", setBroken(true))
	http.HandleFunc("POST /fix/{model}", setBroken(false))
	log.Println("fake-llm 시작: 8000번 포트")
	log.Fatal(http.ListenAndServe(":8000", nil))
}

// sendError는 형식에 맞는 오류를 보내는 함수다.
type sendError func(w http.ResponseWriter, status int, message string)

// broken은 고장 낸 모델이다.
var broken sync.Map

func setBroken(on bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		name := r.PathValue("model")
		if on {
			broken.Store(name, true)
		} else {
			broken.Delete(name)
		}
		writeJSON(w, http.StatusOK, object{"model": name, "broken": on})
	}
}

// simulate는 질문에 담긴 표시대로 오류나 지연을 흉내 낸다. 이미 응답했으면 true를 돌려준다.
func simulate(w http.ResponseWriter, model, question string, fail sendError) bool {
	if _, ok := broken.Load(model); ok {
		fail(w, http.StatusInternalServerError, "고장 난 가짜 모델")
		return true
	}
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

var labelPattern = regexp.MustCompile(`\[[^\[\]]+_\d+\]`)

// toolArguments는 도구를 호출할 때 쓰는 인자다. 스트리밍에서는 조각으로 나눠 보낸다.
func toolArguments(question string) []string {
	label := labelPattern.FindString(question)
	if label == "" {
		return []string{`{"employee":`, `"kim"}`}
	}
	return inPairs(`{"employee":"kim","number":"` + label + `"}`)
}

// inPairs는 글을 두 글자씩 나눈다.
func inPairs(text string) (pairs []string) {
	for part := range slices.Chunk([]rune(text), 2) {
		pairs = append(pairs, string(part))
	}
	return pairs
}

// tokens는 실제 토큰 대신 글자 수를 센다. 같은 내용이면 항상 같은 값이 나온다.
func tokens(text string) int { return utf8.RuneCountInString(text) }

// streamWords는 답변을 0.1초마다 한 단어씩 보낸다. [끊김]이면 도중에 연결을 끊는다.
func streamWords(r *http.Request, question, answer string, send func(word string)) {
	words, wait := strings.SplitAfter(answer, " "), 100*time.Millisecond
	if strings.Contains(question, "[조각]") {
		words, wait = inPairs(answer), 10*time.Millisecond
	}
	for i, word := range words {
		if i == 3 && strings.Contains(question, "[끊김]") {
			panic(http.ErrAbortHandler)
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(wait):
		}
		send(word)
	}
}

// received는 최근에 받은 요청이다. 오래된 것부터 버린다.
var received struct {
	sync.Mutex
	list []object
}

// remember는 받은 요청을 남겨 둔 뒤 next로 넘긴다.
func remember(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(r.Body)
		if err != nil {
			return
		}
		var body any = string(data)
		if json.Valid(data) {
			body = json.RawMessage(data)
		}
		received.Lock()
		received.list = append(received.list, object{"path": r.URL.Path, "body": body})
		received.list = received.list[max(0, len(received.list)-20):]
		received.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(data))
		next(w, r)
	}
}

// showReceived는 최근 요청부터 보여준다.
func showReceived(w http.ResponseWriter, _ *http.Request) {
	received.Lock()
	list := slices.Clone(received.list)
	received.Unlock()
	slices.Reverse(list)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	encoder.Encode(append([]object{}, list...))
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
