package main

import (
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"unicode/utf8"
)

// tryRequest는 콘솔의 문장 시험이 보내는 내용이다. 저장하기 전의 항목도 시험하려고 항목을 함께 받는다.
type tryRequest struct {
	Text  string `json:"text"`
	Items []struct {
		Name     string   `json:"name"`
		BuiltIn  string   `json:"built_in"` // null이면 빈 글이 된다
		Method   string   `json:"method"`
		Values   []string `json:"find_values"`
		Examples []string `json:"extra_examples"`
		Skips    []string `json:"skip_values"`
		Action   string   `json:"action"`
	} `json:"items"`
}

// tryPart는 시험한 문장의 한 조각이다. Item은 걸린 항목의 순서이고, 걸리지 않은 글이면 없다.
type tryPart struct {
	Text string `json:"text"`
	Item *int   `json:"item"`
}

// tryGuardrails는 문장 하나를 실제 질문과 같은 코드로 검사해 보여준다. 문장은 저장하거나 LLM에 보내지 않는다.
func tryGuardrails(ask findPeople, score scoreQuestion) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		refuse := func(message string) {
			writeError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", message)
		}
		var body tryRequest
		if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&body); err != nil {
			refuse("요청 형식이 올바르지 않습니다")
			return
		}
		if utf8.RuneCountInString(body.Text) > 2000 || len(body.Items) > 100 {
			refuse("문장은 2000자, 검사 대상은 100개까지 시험할 수 있습니다")
			return
		}
		var g guards
		var order []int // g의 항목이 body.Items의 몇 번째인지
		for i, item := range body.Items {
			made, err := guardrailItem{Name: item.Name, BuiltIn: item.BuiltIn, Method: item.Method, Values: item.Values, Examples: item.Examples, Skips: item.Skips, Action: item.Action}.rule()
			if err != nil {
				refuse(item.Name + ": 검사할 수 없는 대상입니다")
				return
			}
			if made != nil {
				g, order = append(g, *made), append(order, i)
			}
		}

		content, _ := json.Marshal(body.Text)
		fields := map[string]json.RawMessage{"content": content}
		g, err := g.withPeople(r.Context(), fields, ask)
		if err != nil {
			log.Printf("문장 시험 실패: %v", err)
			writeError(w, http.StatusServiceUnavailable, "server_error", "privacy_check_unavailable", "이름과 주소를 검사하는 서버에 연결할 수 없습니다")
			return
		}
		confidential, err := g.confidential(r.Context(), body.Text, score)
		if err != nil {
			log.Printf("문장 시험 실패: %v", err)
			writeError(w, http.StatusServiceUnavailable, "server_error", "privacy_check_unavailable", "기밀 점수를 매기는 서버에 연결할 수 없습니다")
			return
		}
		masked, err := maskFields(fields, g)
		var blocked errBlocked
		if err != nil && !errors.As(err, &blocked) {
			writeError(w, http.StatusServiceUnavailable, "server_error", "privacy_check_unavailable", "문장을 검사하지 못했습니다")
			return
		}

		parts, done := []tryPart{}, 0
		add := func(text string, item *int) {
			if text != "" {
				parts = append(parts, tryPart{text, item})
			}
		}
		for _, n := range g.find(body.Text, "", true) {
			add(body.Text[done:n.Start], nil)
			for i := range g {
				if &g[i] == n.rule {
					add(body.Text[n.Start:n.End], &order[i])
				}
			}
			done = n.End
		}
		add(body.Text[done:], nil)

		result, answer := "pass", object{"parts": parts, "message": "", "sent": "", "confidential": confidential}
		switch {
		case blocked.kinds != nil:
			result, answer["message"] = actBlock, blocked.Error()
		case len(masked.Counts) > 0:
			result = actMask
		}
		if result != actBlock {
			var sent string
			json.Unmarshal(fields["content"], &sent)
			answer["sent"] = sent
		}
		answer["result"] = result
		writeJSON(w, http.StatusOK, answer)
	}
}
