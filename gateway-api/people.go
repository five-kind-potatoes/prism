package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
)

const (
	kindName    = "이름"
	kindAddress = "주소"
)

// peopleKinds는 inference-api가 쓰는 종류와 검사 항목 이름의 짝이다.
var peopleKinds = map[string]string{"name": kindName, "address": kindAddress}

// peopleTimeout은 모델의 답을 기다리는 시간이다. 짧은 질문은 0.1초도 걸리지 않고, 긴 문서를 붙이면 몇 초 걸린다.
const peopleTimeout = 10 * time.Second

// findPeople은 글마다 이름과 주소의 자리를 찾는다. 테스트에서는 가짜 함수를 넣는다.
type findPeople func(ctx context.Context, texts []string) ([][]foundNumber, error)

// newPeopleFinder는 inference-api에 묻는다. 답을 받지 못하면 오류를 돌려줘 요청이 나가지 않게 한다.
// 주소가 비어 있으면 보안 모델을 두지 않은 곳이라 nil이고, 이름과 주소를 검사하지 않는다. 콘솔은 사용 안 함으로 보여준다.
func newPeopleFinder(baseURL string) findPeople {
	if baseURL == "" {
		return nil
	}
	client := &http.Client{Timeout: peopleTimeout}
	return func(ctx context.Context, texts []string) ([][]foundNumber, error) {
		body, err := json.Marshal(object{"texts": texts})
		if err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(baseURL, "/")+"/find", bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<16))
			return nil, fmt.Errorf("inference-api 응답 %d", resp.StatusCode)
		}
		var answer struct {
			Found [][]struct {
				Kind       string
				Start, End int
			}
		}
		if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
			return nil, err
		}
		if len(answer.Found) != len(texts) {
			return nil, errors.New("inference-api가 답한 글의 수가 다름")
		}
		found := make([][]foundNumber, len(texts))
		for i, spans := range answer.Found {
			last := 0
			for _, s := range spans {
				kind := peopleKinds[s.Kind]
				if kind == "" || s.Start < last || s.End <= s.Start || s.End > len(texts[i]) {
					return nil, errors.New("inference-api의 답이 올바르지 않음")
				}
				found[i] = append(found[i], foundNumber{Kind: kind, Start: s.Start, End: s.End})
				last = s.End
			}
		}
		return found, nil
	}
}

// withPeople은 요청에 든 글의 이름과 주소를 미리 찾아 항목에 붙인다. 두 항목을 담지 않았으면 모델에 묻지 않는다.
func (g guards) withPeople(ctx context.Context, fields map[string]json.RawMessage, ask findPeople) (guards, error) {
	isPeople := func(r rule) bool { return r.BuiltIn && (r.Kind == kindName || r.Kind == kindAddress) }
	if ask == nil || !slices.ContainsFunc(g, isPeople) {
		return g, nil
	}
	var texts []string
	seen := map[string]bool{}
	for name, raw := range fields {
		if name == "model" || name == "prism" {
			continue
		}
		if _, err := walkRequest(raw, name, func(text, _ string, isContent bool) string {
			if isContent && !seen[text] && strings.ContainsFunc(text, unicode.IsLetter) {
				seen[text] = true
				texts = append(texts, text)
			}
			return text
		}); err != nil {
			return nil, err
		}
	}
	if len(texts) == 0 {
		return g, nil
	}
	found, err := ask(ctx, texts)
	if err != nil {
		return nil, fmt.Errorf("이름과 주소를 검사하지 못함: %w", err)
	}
	people := map[string][]foundNumber{}
	for i, text := range texts {
		people[text] = found[i]
	}
	g = slices.Clone(g) // 원래 항목은 다른 요청도 함께 쓴다
	for i := range g {
		if isPeople(g[i]) {
			g[i].people = people
		}
	}
	return g, nil
}
