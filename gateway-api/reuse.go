package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log"
	"net/http"
	"slices"
	"strings"
	"time"
)

// 저장한 답변을 다시 쓰는 범위. 서비스마다 콘솔에서 정한다
const (
	reuseSame    = "same"    // 똑같은 질문
	reuseSimilar = "similar" // 똑같은 질문과 말투만 다른 질문
)

// maxKeptBytes보다 긴 답변은 저장하지 않는다.
const maxKeptBytes = 64 << 10

// reusableFields는 답변을 다시 써도 되는 요청에 들어갈 수 있는 항목이다. 도구처럼 여기 없는 항목이 있으면 저장하지 않는다.
// false는 답변이 달라지지 않아 질문을 비교할 때 빼는 항목이다.
var reusableFields = map[string]bool{
	"messages": true, "max_tokens": true, "max_completion_tokens": true, "temperature": true, "top_p": true, "seed": true, "stop": true,
	"reasoning_effort": true, "verbosity": true, "response_format": true, "presence_penalty": true, "frequency_penalty": true, "n": true,
	"model": false, "prism": false, "stream": false, "stream_options": false, "user": false, "metadata": false, "store": false, "service_tier": false,
	"prompt_cache_key": false, "prompt_cache_retention": false, "safety_identifier": false,
}

// keptAnswer는 Redis에 저장하는 답변이다. 암호화해서 넣고, 질문은 저장하지 않는다.
type keptAnswer struct {
	Text  string `json:"text"`
	Model string `json:"model"`
	Cost  money  `json:"cost"` // 처음 만들 때 든 금액
}

// reuse는 요청 하나의 답변을 저장할 자리와, 지금 받고 있는 답변이다. nil이면 아무 일도 하지 않는다.
type reuse struct {
	same, similar string // Redis에서의 이름. 말투만 다른 질문을 찾지 않으면 similar가 비어 있다
	model         string // 이 모델이 답했을 때만 저장한다

	text   strings.Builder
	finish string
	odd    bool // 글이 아닌 것이 섞여 저장하면 안 된다
}

// reuseFor는 답변을 다시 써도 되는 질문인지 보고 저장할 자리를 정한다. 안 되면 nil이다.
// 서비스, 돈을 내는 팀, 모델, 지시문, 참고 문서와 버전이 하나라도 다르면 자리가 달라져 서로의 답변을 볼 수 없다.
func (g *gateway) reuseFor(c *conversation, m model) *reuse {
	who, req, masked := c.entry.Caller, c.req, c.masked
	if g.store == nil || g.box == nil || who.ServiceID == 0 || who.Saving.Reuse != reuseSame && who.Saving.Reuse != reuseSimilar {
		return nil
	}
	// 개인정보나 기밀이 걸린 질문은 가렸더라도 저장하지 않는다
	if len(masked.Counts)+len(masked.Logged)+len(masked.ExceptionIDs) > 0 || masked.InternalOnly || req.Answers != 1 {
		return nil
	}
	compared := map[string]json.RawMessage{}
	for name, value := range req.fields {
		matters, known := reusableFields[name]
		if isNull(value) {
			continue
		}
		if !known {
			return nil
		}
		if matters {
			compared[name] = value
		}
	}
	var messages []struct {
		Role      string          `json:"role"`
		Content   json.RawMessage `json:"content"`
		Name      string          `json:"name,omitempty"`
		ToolCalls json.RawMessage `json:"tool_calls,omitempty"`
	}
	if json.Unmarshal(compared["messages"], &messages) != nil {
		return nil
	}
	questions := 0
	for i, msg := range messages {
		// 도구 결과에는 그 직원만 볼 수 있는 내용이 있을 수 있고, 이미지 주소는 같아도 내용이 바뀔 수 있다
		if msg.Role == "tool" || !isNull(msg.ToolCalls) {
			return nil
		}
		texts, err := textParts(msg.Content)
		if err != nil {
			return nil
		}
		messages[i].Content, _ = json.Marshal(texts)
		if !isInstruction(msg.Role) {
			questions++
		}
	}
	name := func(kind string) string {
		compared["messages"], _ = json.Marshal(messages)
		data, _ := json.Marshal([]any{kind, who.ServiceID, who.TeamID, who.Saving.ReuseVersion, c.entry.Alias, m.id(), req.MaxTokens,
			req.Prism.Task, req.Prism.PromptVersion, req.Prism.References, compared})
		sum := sha256.Sum256(data)
		return "answer:" + hex.EncodeToString(sum[:])
	}
	kept := &reuse{model: m.id(), same: name(reuseSame)}
	// 앞선 대화가 있으면 같은 말도 뜻이 달라진다. 첫 질문만 말투를 걷어 내고 비교한다
	if last := len(messages) - 1; who.Saving.Reuse == reuseSimilar && questions == 1 && messages[last].Role == "user" {
		texts, _ := textParts(c.lastContent())
		if plain := plainQuestion(strings.Join(texts, "\n")); plain != "" {
			messages[last].Content, _ = json.Marshal(plain)
			kept.similar = name(reuseSimilar)
		}
	}
	return kept
}

// lastContent는 마지막 메시지의 내용이다.
func (c *conversation) lastContent() json.RawMessage {
	var messages []struct {
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(c.req.fields["messages"], &messages) != nil || len(messages) == 0 {
		return nil
	}
	return messages[len(messages)-1].Content
}

// answerAgain은 저장한 답변이 있으면 보내고 true를 돌려준다. Redis가 고장 났거나 답변을 풀 수 없으면 없는 것으로 친다.
func (g *gateway) answerAgain(c *conversation, m model) bool {
	if c.reuse == nil || c.req.Prism.Fresh {
		return false
	}
	names := []string{c.reuse.same}
	if c.reuse.similar != "" {
		names = append(names, c.reuse.similar)
	}
	var found []any
	if g.store.run(c.r.Context(), func(ctx context.Context) (err error) {
		found, err = g.store.rdb.MGet(ctx, names...).Result()
		return err
	}) != nil {
		return false
	}
	for i, value := range found {
		sealed, ok := value.(string)
		if !ok {
			continue
		}
		plain, err := openKey(g.box, names[i], []byte(sealed))
		var kept keptAnswer
		if err != nil || json.Unmarshal([]byte(plain), &kept) != nil || kept.Text == "" {
			log.Printf("저장한 답변을 읽지 못해 LLM을 부릅니다: id=%s", c.entry.ID)
			continue
		}
		c.entry.Model, c.entry.Usage, c.entry.Saved = m, &usage{}, &kept.Cost
		c.entry.Reused = []string{reuseSame, reuseSimilar}[i]
		c.w.Header().Set("X-Prism-Reused", c.entry.Reused)
		c.sendKept(kept)
		return true
	}
	return false
}

// sendKept는 저장한 답변을 서비스가 요청한 형식으로 보낸다. 이번에 쓴 토큰은 없으므로 사용량은 0이다.
func (c *conversation) sendKept(kept keptAnswer) {
	id, created := "chatcmpl-"+c.entry.ID, time.Now().Unix()
	if !c.req.Stream {
		c.entry.Status = http.StatusOK
		writeJSON(c.w, http.StatusOK, object{
			"id": id, "object": "chat.completion", "created": created, "model": kept.Model,
			"choices": []object{{"index": 0, "message": object{"role": "assistant", "content": kept.Text}, "finish_reason": "stop"}},
			"usage":   usage{},
		})
		return
	}
	c.open()
	ms := time.Since(c.start).Milliseconds()
	c.entry.FirstTokenMS = &ms
	send := func(choices []object, used any) bool {
		data, _ := json.Marshal(object{"id": id, "object": "chat.completion.chunk", "created": created, "model": kept.Model, "choices": choices, "usage": used})
		return c.send(data)
	}
	ok := send([]object{{"index": 0, "delta": object{"role": "assistant", "content": kept.Text}, "finish_reason": nil}}, nil) &&
		send([]object{{"index": 0, "delta": object{}, "finish_reason": "stop"}}, nil)
	if ok && c.req.WantUsage {
		ok = send([]object{}, usage{})
	}
	if !ok || !c.send([]byte("[DONE]")) {
		c.gone()
	}
}

// begin은 LLM을 새로 부를 때 받은 글을 비운다. 끊긴 답변 뒤에 다시 만든 답변을 이어 붙이지 않게 한다.
func (k *reuse) begin() {
	if k != nil {
		k.text.Reset()
		k.finish, k.odd = "", false
	}
}

func (k *reuse) seeChunk(part chunk) {
	if k == nil {
		return
	}
	for _, choice := range part.Choices {
		k.text.WriteString(choice.Delta.Content)
		k.odd = k.odd || choice.Delta.Refusal != "" || len(choice.Delta.ToolCalls) > 0 || k.text.Len() > maxKeptBytes
		if choice.FinishReason != "" {
			k.finish = choice.FinishReason
		}
	}
}

func (k *reuse) seeAnswer(answer []byte) {
	if k == nil {
		return
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content   string            `json:"content"`
				Refusal   string            `json:"refusal"`
				ToolCalls []json.RawMessage `json:"tool_calls"`
			} `json:"message"`
			FinishReason string `json:"finish_reason"`
		} `json:"choices"`
	}
	if json.Unmarshal(answer, &parsed) != nil || len(parsed.Choices) != 1 {
		k.odd = true
		return
	}
	choice := parsed.Choices[0]
	k.text.WriteString(choice.Message.Content)
	k.finish, k.odd = choice.FinishReason, choice.Message.Refusal != "" || len(choice.Message.ToolCalls) > 0 || len(choice.Message.Content) > maxKeptBytes
}

// keepAnswer는 끝까지 받은 답변을 정해진 시간만 저장한다. 잘리거나 거절한 답변, 대체 모델이나 저비용 모델이 한 답변은 저장하지 않는다.
func (g *gateway) keepAnswer(c *conversation, m model) {
	k := c.reuse
	if k == nil || k.odd || k.finish != "stop" || k.model != m.id() || strings.TrimSpace(k.text.String()) == "" {
		return
	}
	kept := keptAnswer{Text: k.text.String(), Model: m.Name}
	if c.entry.Usage != nil {
		kept.Cost = m.Price.cost(*c.entry.Usage)
	}
	plain, _ := json.Marshal(kept)
	life := time.Duration(c.entry.Caller.Saving.ReuseMinutes) * time.Minute
	if life <= 0 {
		return
	}
	// 시간이 지나면 Redis가 스스로 지운다. 저장하지 못해도 답변은 이미 보냈다
	_ = g.store.run(c.r.Context(), func(ctx context.Context) error {
		pipe := g.store.rdb.Pipeline()
		for _, name := range slices.DeleteFunc([]string{k.same, k.similar}, func(s string) bool { return s == "" }) {
			sealed, err := sealKey(g.box, name, string(plain))
			if err != nil {
				return nil
			}
			pipe.Set(ctx, name, sealed, life)
		}
		_, err := pipe.Exec(ctx)
		return err
	})
}

func isInstruction(role string) bool { return role == "system" || role == "developer" }
