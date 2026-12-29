package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
)

// streamRestorer는 나눠서 오는 답변의 이름표를 되돌린다. 요청마다 하나씩 만든다.
type streamRestorer struct {
	mask *mask
	held map[heldKey]string // 이름표의 시작일 수 있어 아직 보내지 않은 글
}

// heldKey는 글이 어느 자리에서 왔는지 나타낸다. 답변과 도구 인자가 섞이지 않게 따로 보관한다.
type heldKey struct {
	Choice any
	Field  string // content, refusal, arguments
	Tool   any    // arguments일 때 몇 번째 도구인지
}

func newStreamRestorer(m *mask) *streamRestorer {
	return &streamRestorer{m, map[heldKey]string{}}
}

// next는 이름표를 되돌린 OpenAI 조각 0개 이상을 돌려준다.
func (s *streamRestorer) next(data []byte) ([][]byte, error) {
	if len(s.mask.numbers) == 0 {
		return [][]byte{data}, nil // 가린 번호가 없으면 받은 그대로 보낸다
	}
	var chunk object
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if err := decoder.Decode(&chunk); err != nil {
		return nil, err
	}
	choices, _ := chunk["choices"].([]any)
	if len(choices) == 0 {
		return [][]byte{data}, nil
	}

	var kept, leftovers []any
	for _, item := range choices {
		choice, _ := item.(object)
		delta, _ := choice["delta"].(object)
		if delta == nil {
			kept = append(kept, item)
			continue
		}
		index, finished := choice["index"], choice["finish_reason"] != nil
		withheld := false
		for _, field := range []string{"content", "refusal"} {
			withheld = s.restoreField(delta, field, heldKey{index, field, nil}, finished) || withheld
		}
		if calls, ok := delta["tool_calls"].([]any); ok {
			calls = slices.DeleteFunc(calls, func(item any) bool {
				call, _ := item.(object)
				function, _ := call["function"].(object)
				if function == nil {
					return false
				}
				empty := s.restoreField(function, "arguments", heldKey{index, "arguments", call["index"]}, finished)
				withheld = withheld || empty
				if empty && call["id"] != nil {
					function["arguments"] = "" // 도구 이름을 알리는 첫 조각은 보내야 한다
					return false
				}
				return empty
			})
			if delta["tool_calls"] = calls; len(calls) == 0 {
				delete(delta, "tool_calls")
			}
		}
		if finished {
			leftovers = append(leftovers, s.takeHeld(index)...)
		} else if withheld && len(delta) == 0 {
			continue // 모두 보관해서 보낼 것이 없다
		}
		kept = append(kept, choice)
	}

	var out [][]byte
	if len(leftovers) > 0 { // 끝까지 이름표가 되지 않은 글을, 끝났다는 조각보다 먼저 보낸다
		extra := object{}
		for name, value := range chunk {
			extra[name] = value
		}
		extra["choices"], extra["usage"] = leftovers, nil
		data, err := encode(extra)
		if err != nil {
			return nil, err
		}
		out = append(out, data)
	}
	if len(kept) == 0 && chunk["usage"] == nil {
		return out, nil
	}
	if kept == nil {
		kept = []any{}
	}
	chunk["choices"] = kept
	data, err := encode(chunk)
	return append(out, data), err
}

// restoreField는 글 하나를 되돌린다. 받은 글을 모두 보관했으면 항목을 지우고 true를 돌려준다.
func (s *streamRestorer) restoreField(in object, field string, key heldKey, last bool) bool {
	text, _ := in[field].(string)
	if text == "" {
		return false
	}
	out, held := s.mask.restore(s.held[key]+text, last)
	delete(s.held, key)
	if held != "" {
		s.held[key] = held
	}
	in[field] = out
	if out == "" {
		delete(in, field)
	}
	return out == ""
}

// takeHeld는 보관하던 글을 모두 꺼내 조각에 넣을 모양으로 만든다.
func (s *streamRestorer) takeHeld(choice any) []any {
	var keys []heldKey
	for key := range s.held {
		if key.Choice == choice {
			keys = append(keys, key)
		}
	}
	slices.SortFunc(keys, func(a, b heldKey) int { return bytes.Compare([]byte(fmt.Sprint(a)), []byte(fmt.Sprint(b))) })
	var out []any
	for _, key := range keys {
		delta := object{key.Field: s.held[key]}
		if key.Field == "arguments" {
			delta = object{"tool_calls": []object{{"index": key.Tool, "function": delta}}}
		}
		out = append(out, object{"index": choice, "delta": delta, "finish_reason": nil})
		delete(s.held, key)
	}
	return out
}

func encode(value any) ([]byte, error) {
	var out bytes.Buffer
	err := writeJSONTo(&out, value)
	return out.Bytes(), err
}
