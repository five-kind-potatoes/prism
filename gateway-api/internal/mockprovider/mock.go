// Package mockprovider는 키와 비용 없이 시험하는 가짜 AI 회사다.
// 모델 이름으로 상황을 고른다. 예: mock-429를 부르면 요청 몰림 오류를 준다.
package mockprovider

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"
)

// Key는 가짜 AI 회사가 받아 주는 유일한 키다.
const Key = "mock-key"

// Models는 부를 수 있는 모델과 그때 생기는 일이다.
var Models = []string{
	"mock-ok",        // 정상
	"mock-401",       // 키가 틀림
	"mock-403",       // 권한 없음
	"mock-429",       // 요청 몰림
	"mock-quota",     // 낸 돈을 다 씀
	"mock-500",       // 서버 오류
	"mock-slow",      // 응답 없음
	"mock-cut",       // 실시간 답변 도중 끊김
	"mock-stall",     // 실시간 답변 도중 멈춤
	"mock-no-done",   // 끝 표시([DONE]) 없이 정상으로 끝남
	"mock-parts",     // 답변을 목록 모양으로 줌
	"mock-error-200", // 정상 상태로 오류를 보냄
}

// Handler는 가짜 AI 회사의 주소를 만든다.
// mux는 주소마다 할 일을 정해 두는 안내판이다. GET /models와 POST /chat/completions 두 주소만 있다.
func Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /models", func(w http.ResponseWriter, r *http.Request) {
		if !allowed(w, r) {
			return
		}
		data := []map[string]string{}
		for _, m := range Models {
			data = append(data, map[string]string{"id": m, "object": "model"})
		}
		send(w, 200, map[string]any{"object": "list", "data": data})
	})
	mux.HandleFunc("POST /chat/completions", chat)
	return mux
}

// w는 답을 적어 보내는 곳이고, r은 들어온 요청이다. 키가 맞으면 true, 틀리면 401을 보내고 false를 준다.
func allowed(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Authorization") == "Bearer "+Key {
		return true
	}
	fail(w, 401, "invalid_api_key", "Incorrect API key provided: "+r.Header.Get("Authorization"))
	return false
}

// 요청에 적힌 모델 이름을 보고 정상 답변을 줄지, 어떤 오류를 낼지 정한다.
func chat(w http.ResponseWriter, r *http.Request) {
	if !allowed(w, r) {
		return
	}
	// 들어온 JSON에서 필요한 칸만 읽는다.
	var in struct {
		Model    string
		Messages []struct{ Role, Content string }
		Stream   bool
		Options  *struct {
			Usage bool `json:"include_usage"`
		} `json:"stream_options"`
	}
	if json.NewDecoder(r.Body).Decode(&in) != nil || len(in.Messages) == 0 {
		fail(w, 400, "invalid_request_error", "messages is required")
		return
	}
	// 모델 이름별로 일부러 오류를 낸다. 여기에 없는 이름(mock-ok 등)은 그대로 아래로 내려간다.
	switch in.Model {
	case "mock-401":
		fail(w, 401, "invalid_api_key", "Incorrect API key")
		return
	case "mock-403":
		fail(w, 403, "permission_denied", "no access to model")
		return
	case "mock-429":
		fail(w, 429, "rate_limit_exceeded", "Too many requests")
		return
	case "mock-quota":
		fail(w, 429, "insufficient_quota", "You exceeded your current quota")
		return
	case "mock-500":
		fail(w, 500, "server_error", "boom")
		return
	case "mock-slow":
		// <-는 신호가 올 때까지 기다린다는 뜻이다. 부른 쪽이 포기할 때까지 아무 답도 하지 않는다.
		<-r.Context().Done()
		return
	case "mock-error-200":
		if !in.Stream {
			fail(w, 200, "server_error", "boom")
			return
		}
	}

	// 여기부터 정상 답변이다. 실제 AI처럼 보이도록 답변을 두 조각으로 나눠 둔다.
	pieces := []string{"가짜 답변: ", in.Messages[len(in.Messages)-1].Content}
	usage := map[string]int{"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
	// 실시간이 아니면 두 조각을 합쳐 한 번에 보내고 끝낸다.
	if !in.Stream {
		var text any = strings.Join(pieces, "")
		if in.Model == "mock-parts" {
			text = []map[string]any{{"type": "thinking", "thinking": []any{}}, {"type": "text", "text": text}}
		}
		send(w, 200, map[string]any{
			"object":  "chat.completion",
			"choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": text}, "finish_reason": "stop"}},
			"usage":   usage,
		})
		return
	}

	// 여기부터는 실시간 답변이다. event는 조각 하나를 "data: ..." 줄로 보내고, Flush로 바로 내보낸다.
	w.Header().Set("Content-Type", "text/event-stream")
	event := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Fprintf(w, "data: %s\n\n", b)
		w.(http.Flusher).Flush()
	}
	// delta는 진짜 AI 회사가 보내는 것과 같은 모양의 답변 조각을 만든다.
	delta := func(text string, finish any) map[string]any {
		return map[string]any{"object": "chat.completion.chunk", "usage": nil,
			"choices": []any{map[string]any{"index": 0, "delta": map[string]any{"content": text}, "finish_reason": finish}}}
	}
	fmt.Fprint(w, ": keep-alive\n\n")
	if in.Model == "mock-error-200" {
		event(map[string]any{"error": map[string]string{"message": "boom"}})
		return
	}
	// 첫 조각을 보낸 뒤, 시험할 상황이면 여기서 끊거나(mock-cut) 멈춘다(mock-stall).
	event(delta(pieces[0], nil))
	switch in.Model {
	case "mock-cut":
		return
	case "mock-stall":
		<-r.Context().Done()
		return
	}
	time.Sleep(20 * time.Millisecond)
	event(delta(pieces[1], nil))
	event(delta("", "stop"))
	if in.Options != nil && in.Options.Usage {
		event(map[string]any{"object": "chat.completion.chunk", "choices": []any{}, "usage": usage})
	}
	if in.Model != "mock-no-done" {
		fmt.Fprint(w, "data: [DONE]\n\n")
	}
}

// OpenAI와 같은 모양으로 오류를 보낸다.
func fail(w http.ResponseWriter, status int, code, message string) {
	send(w, status, map[string]any{"error": map[string]string{"code": code, "type": code, "message": message}})
}

// 상태 번호와 JSON 내용을 보낸다.
func send(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
