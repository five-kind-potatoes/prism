package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"time"

	"github.com/redis/go-redis/v9"
)

// Claude는 표시해 둔 곳까지의 글을 5분 동안 기억한다(프롬프트 캐싱). 기억시킬 때는 입력 요금의 1.25배, 다시 읽을 때는 훨씬 적게 낸다.
// OpenAI와 Gemini는 표시하지 않아도 스스로 기억한다.
const (
	promptCacheLife = 5 * time.Minute
	// minCacheBytes보다 짧은 글은 Claude가 기억하지 않는다. 가장 짧은 기준이 512토큰이고 한글은 한 글자가 3바이트다
	minCacheBytes = 1500
)

var cacheMark = object{"type": "ephemeral"}

// markForCache는 다시 보낼 것이 분명한 곳에만 표시한다. 한 번 쓰고 마는 글까지 기억시키면 오히려 비싸진다.
//   - 이어지는 대화: 다음 질문에 지금까지의 대화를 그대로 다시 보내므로 마지막 메시지에 표시한다
//   - 지시문과 도구: 5분 안에 같은 것을 보낸 적이 있을 때만(repeats) 표시한다
func markForCache(out object, messages []claudeMessage, repeats bool) {
	if repeats {
		if system, ok := out["system"].(string); ok {
			out["system"] = []object{{"type": "text", "text": system, "cache_control": cacheMark}}
		} else if tools, ok := out["tools"].([]object); ok && len(tools) > 0 {
			tools[len(tools)-1]["cache_control"] = cacheMark
		}
	}
	isTalk := false
	for _, m := range messages {
		isTalk = isTalk || m.Role == "assistant"
	}
	if !isTalk {
		return
	}
	if all, err := json.Marshal(object{"system": out["system"], "tools": out["tools"], "messages": messages}); err != nil || len(all) < minCacheBytes {
		return
	}
	blocks := messages[len(messages)-1].Content
	blocks[len(blocks)-1]["cache_control"] = cacheMark
}

// promptSeen은 같은 지시문과 도구를 5분 안에 이 모델로 보낸 적이 있는지 알려주고, 이번에 보낸 것을 적어 둔다.
// 글은 남기지 않고 해시만 둔다. Redis가 고장 나면 처음 보는 것으로 친다.
func promptSeen(ctx context.Context, store *shared, m model, fields map[string]json.RawMessage) bool {
	if store == nil {
		return false
	}
	var messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(fields["messages"], &messages) != nil {
		return false
	}
	size, hash := len(fields["tools"]), sha256.New()
	hash.Write(fields["tools"])
	for _, msg := range messages {
		if msg.Role == "system" || msg.Role == "developer" {
			size += len(msg.Content)
			hash.Write([]byte{0})
			hash.Write(msg.Content)
		}
	}
	if size < minCacheBytes {
		return false
	}
	name := "prompt:" + m.id() + ":" + hex.EncodeToString(hash.Sum(nil))
	seen := false
	err := store.run(ctx, func(ctx context.Context) error {
		old, err := store.rdb.SetArgs(ctx, name, 1, redis.SetArgs{TTL: promptCacheLife, Get: true}).Result()
		seen = old != ""
		return err
	})
	return err == nil && seen
}
