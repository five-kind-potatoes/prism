package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 시맨틱 캐시: 뜻이 같은 질문에는 LLM을 부르지 않고 저장한 답변을 보낸다.
// 순서는 가드레일 → 임베딩 한 번 → 캐시 찾기 → (없으면) 같은 임베딩으로 라우터 → LLM이다.
// 라우터의 난이도 판단은 캐시를 쓸지 정하는 데 관여하지 않는다.
const (
	cacheDays      = 30                     // 답변을 보관하는 기간. 0039 마이그레이션의 설명과 같다
	cacheTimeout   = 100 * time.Millisecond // DB에서 찾기를 기다리는 시간
	cacheTries     = 5                      // 가장 비슷한 질문 몇 개까지 견줘 볼지
	maxCacheAnswer = 64 << 10               // 이보다 긴 답변은 저장하지 않는다
)

// answerCache는 저장한 답변을 찾고 저장한다.
type answerCache struct {
	embed func(ctx context.Context, question string) (vector []float32, version string, err error)
	store cacheStore
}

// cacheStore는 답변을 보관하는 곳이다. 테스트에서는 DB 대신 메모리에 둔다.
type cacheStore interface {
	// nearest는 같은 서비스, 팀, scope의 답변을 비슷한 순서로 돌려준다.
	nearest(ctx context.Context, slot *cacheSlot, aliases []string) ([]cachedAnswer, error)
	save(ctx context.Context, slot *cacheSlot, m model, alias string, cost money) error
	deleteOld(ctx context.Context) (int64, error)
}

// cachedAnswer는 저장한 답변 하나다.
type cachedAnswer struct {
	Question   string
	Answer     string
	Alias      string // 답한 별칭
	Model      model  // 이름만 있고 요금은 없다. 다시 쓰는 데는 비용이 들지 않는다
	Cost       money  // 답변을 만들 때 든 비용
	Similarity float64
}

// cacheSlot은 이번 답변을 저장할 자리와, 지금까지 받은 답변이다. nil이어도 부를 수 있다.
type cacheSlot struct {
	ServiceID, TeamID int64
	Scope             [sha256.Size]byte
	Question          string
	Vector            []float32

	answer strings.Builder
	finish string
	broken bool // 글이 아닌 답변이 섞여 있어 저장하지 않는다
}

func newAnswerCacheFromEnv(db *pgxpool.Pool) *answerCache {
	baseURL := strings.TrimRight(strings.TrimSpace(os.Getenv("ROUTER_URL")), "/")
	if baseURL == "" {
		return nil
	}
	return &answerCache{embed: embedByRouter(baseURL, routerTimeout()), store: dbCache{db}}
}

// embedByRouter는 router-api의 임베딩 모델로 질문을 벡터로 바꾼다.
func embedByRouter(baseURL string, timeout time.Duration) func(context.Context, string) ([]float32, string, error) {
	client := &http.Client{}
	return func(ctx context.Context, question string) ([]float32, string, error) {
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		body, _ := json.Marshal(map[string]string{"query": question})
		r, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/embed", bytes.NewReader(body))
		if err != nil {
			return nil, "", err
		}
		r.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(r)
		if err != nil {
			return nil, "", err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return nil, "", fmt.Errorf("status=%d", resp.StatusCode)
		}
		var parsed struct {
			Vector  []float32 `json:"vector"`
			Version string    `json:"version"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<16)).Decode(&parsed); err != nil {
			return nil, "", err
		}
		if len(parsed.Vector) == 0 {
			return nil, "", errors.New("벡터가 비어 있음")
		}
		return parsed.Vector, parsed.Version, nil
	}
}

// sendCached는 저장한 답변이 있으면 보내고 true를 돌려준다.
// 없으면 이번 답변을 저장할 자리(c.slot)와 라우터가 다시 쓸 벡터(c.req.Vector)를 준비한다.
func (g *gateway) sendCached(c *conversation) bool {
	caller, ctx := c.entry.Caller, c.r.Context()
	// 직원 개인 키는 여러 직원이 한 서비스로 묶이므로 쓰지 않는다. findPayer가 바꾸기 전의 값으로 확인한다
	if g.cache == nil || !caller.CacheOn || caller.ServiceID == 0 || callerFrom(ctx).AccountID != 0 {
		return false
	}
	if len(c.masked.Counts) > 0 || len(c.masked.Logged) > 0 || !caller.canUse(c.req.Alias) {
		return false
	}
	question, scope, ok := cacheable(c.req)
	if !ok {
		return false
	}
	vector, version, err := g.cache.embed(ctx, question)
	if err != nil {
		log.Printf("임베딩 실패, 캐시를 건너뜁니다: id=%s: %v", c.entry.ID, err)
		return false
	}
	c.req.Vector = vector
	slot := &cacheSlot{
		ServiceID: caller.ServiceID, TeamID: caller.TeamID,
		Scope: sha256.Sum256(append([]byte(version+"\n"), scope...)), Question: question, Vector: vector,
	}
	// 새로 만든 답변은 저장하되, 저장한 답변은 쓰지 않겠다는 요청이다. "다시 답변"에 쓴다
	if !strings.Contains(strings.ToLower(c.r.Header.Get("Cache-Control")), "no-cache") {
		findCtx, cancel := context.WithTimeout(ctx, cacheTimeout)
		found, err := g.cache.store.nearest(findCtx, slot, caller.Aliases)
		cancel()
		if err != nil { // 저장도 실패할 가능성이 크므로 이번 요청은 캐시를 아예 쓰지 않는다
			log.Printf("캐시 찾기 실패, 건너뜁니다: id=%s: %v", c.entry.ID, err)
			return false
		}
		for _, a := range found {
			if a.Similarity >= minSimilarity && sameQuestion(question, a.Question) && g.replay(c, a) {
				return true
			}
		}
	}
	c.slot = slot
	c.w.Header().Set("X-Prism-Cache", "miss")
	return false
}

// replay는 저장한 답변을 서비스가 요청한 형식으로 보낸다. 비용은 없지만 분당 요청 수에는 센다.
// 한도를 넘었으면 false를 돌려주고, 이어서 하는 한도 확인이 오류를 알린다.
func (g *gateway) replay(c *conversation, a cachedAnswer) bool {
	rate, err := g.limits.take(c.r.Context(), c.entry.Caller, 0)
	if err != nil {
		return false
	}
	defer g.limits.finish(c.r.Context(), rate, 0)

	e := c.entry
	if e.Alias == autoAlias {
		e.Requested, e.RouteReason = autoAlias, "semantic_cache"
	}
	e.Alias, e.Model, e.Cached, e.Usage, e.Status = a.Alias, a.Model, &a, &usage{}, http.StatusOK
	ms := time.Since(c.start).Milliseconds()
	e.FirstTokenMS = &ms

	h := c.w.Header()
	h.Set("X-Prism-Cache", "hit")
	h.Set("X-Prism-Cache-Similarity", strconv.FormatFloat(a.Similarity, 'f', 4, 64))
	if e.Requested != "" {
		h.Set("X-Prism-Routed-Alias", a.Alias)
		h.Set("X-Prism-Route-Reason", e.RouteReason)
	}
	head := object{"id": e.ID, "object": "chat.completion", "created": time.Now().Unix(), "model": a.Model.Name}
	noUsage := object{"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
	if !c.req.Stream {
		head["choices"] = []object{{"index": 0, "message": object{"role": "assistant", "content": a.Answer}, "finish_reason": "stop"}}
		head["usage"] = noUsage
		h.Set("Content-Type", "application/json")
		data, _ := encode(head)
		c.w.Write(data)
		return true
	}
	head["object"] = "chat.completion.chunk"
	piece := func(choices []object, more object) []byte {
		head["choices"] = choices
		delete(head, "usage")
		if more != nil {
			head["usage"] = more
		}
		data, _ := encode(head)
		return data
	}
	pieces := [][]byte{
		piece([]object{{"index": 0, "delta": object{"role": "assistant", "content": a.Answer}, "finish_reason": nil}}, nil),
		piece([]object{{"index": 0, "delta": object{}, "finish_reason": "stop"}}, nil),
	}
	if c.req.WantUsage {
		pieces = append(pieces, piece([]object{}, noUsage))
	}
	c.open()
	for _, data := range append(pieces, []byte("[DONE]")) {
		if !c.send(data) {
			e.ErrorCode = "client_disconnected"
			break
		}
	}
	return true
}

// keepAnswer는 끝까지 잘 받은 답변을 저장한다. 서비스는 이미 답변을 받았으므로 기다리지 않게 따로 실행한다.
// 대체 모델이나 저비용 전환으로 다른 모델이 답했으면 저장하지 않는다.
func (g *gateway) keepAnswer(c *conversation, first model) {
	s, e := c.slot, c.entry
	if s == nil || s.broken || s.finish != "stop" || e.Status != http.StatusOK || e.ErrorCode != "" || e.Usage == nil || e.Model.id() != first.id() {
		return
	}
	answer := s.answer.String()
	if strings.TrimSpace(answer) == "" || len(answer) > maxCacheAnswer || len(findSensitive(answer, "")) > 0 {
		return
	}
	alias, m, cost, id := e.Alias, e.Model, e.Model.Price.cost(*e.Usage), e.ID
	ctx := context.WithoutCancel(c.r.Context())
	go func() {
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if err := g.cache.store.save(ctx, s, m, alias, cost); err != nil {
			log.Printf("답변을 캐시에 저장하지 못함: id=%s: %v", id, err)
		}
	}()
}

// watch는 보관 기간이 지난 답변을 한 시간마다 지운다.
func (a *answerCache) watch(ctx context.Context) {
	if a == nil {
		return
	}
	for {
		deleteCtx, cancel := context.WithTimeout(ctx, time.Minute)
		if n, err := a.store.deleteOld(deleteCtx); err != nil && ctx.Err() == nil {
			log.Printf("오래된 캐시 삭제 실패: %v", err)
		} else if n > 0 {
			log.Printf("보관 기간이 지난 캐시 %d건 삭제", n)
		}
		cancel()
		if !wait(ctx, time.Hour) {
			return
		}
	}
}

func (s *cacheSlot) reset() {
	if s != nil {
		s.answer.Reset()
		s.finish, s.broken = "", false
	}
}

// readChunk는 나눠서 오는 답변을 모은다.
func (s *cacheSlot) readChunk(part chunk) {
	if s == nil {
		return
	}
	for _, choice := range part.Choices {
		s.add(choice.Delta.Content, choice.FinishReason, choice.Delta.Refusal != "" || len(choice.Delta.ToolCalls) > 0)
	}
}

// readAnswer는 한 번에 온 답변(OpenAI 형식)을 읽는다.
func (s *cacheSlot) readAnswer(body []byte) {
	if s == nil {
		return
	}
	s.reset()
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
	if json.Unmarshal(body, &parsed) != nil || len(parsed.Choices) != 1 {
		s.broken = true
		return
	}
	choice := parsed.Choices[0]
	s.add(choice.Message.Content, choice.FinishReason, choice.Message.Refusal != "" || len(choice.Message.ToolCalls) > 0)
}

func (s *cacheSlot) add(text, finish string, notText bool) {
	s.broken = s.broken || notText || s.answer.Len() > maxCacheAnswer
	if !s.broken {
		s.answer.WriteString(text)
	}
	if finish != "" {
		s.finish = finish
	}
}

// dbCache는 PostgreSQL의 answer_cache 테이블에 답변을 둔다.
type dbCache struct{ db *pgxpool.Pool }

func vectorText(v []float32) string {
	out := []byte{'['}
	for i, x := range v {
		if i > 0 {
			out = append(out, ',')
		}
		out = strconv.AppendFloat(out, float64(x), 'g', -1, 32)
	}
	return string(append(out, ']'))
}

// nearest는 별칭이 지금도 답한 모델을 가리킬 때만 찾는다. 그래서 관리자가 모델을 바꾸면 옛 답변은 쓰지 않는다.
func (d dbCache) nearest(ctx context.Context, s *cacheSlot, aliases []string) ([]cachedAnswer, error) {
	if aliases == nil {
		aliases = []string{}
	}
	// (SELECT $4)로 감싸야 글자를 벡터로 한 번만 바꾼다. 그냥 쓰면 저장한 답변마다 다시 바꿔 1만 개에 0.7초가 걸렸다
	rows, _ := d.db.Query(ctx, `
		SELECT c.question, c.answer, c.alias, m.provider, m.name, (c.cost_usd * 100000000)::bigint,
		       1 - (c.embedding <=> (SELECT $4::text::vector))
		FROM answer_cache c
		JOIN model_aliases a ON a.alias = c.alias AND a.model_id = c.model_id
		JOIN models m ON m.id = c.model_id AND m.is_enabled
		WHERE c.service_id = $1 AND c.team_id = $2 AND c.scope = $3
		  AND c.created_at > now() - make_interval(days => $5)
		  AND (cardinality($6::text[]) = 0 OR c.alias = ANY($6))
		ORDER BY c.embedding <=> (SELECT $4::text::vector)
		LIMIT $7`, s.ServiceID, s.TeamID, s.Scope[:], vectorText(s.Vector), cacheDays, aliases, cacheTries)
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (a cachedAnswer, err error) {
		err = row.Scan(&a.Question, &a.Answer, &a.Alias, &a.Model.Provider, &a.Model.Name, &a.Cost, &a.Similarity)
		return a, err
	})
}

// save는 같은 질문이 이미 있으면 새 답변으로 바꾼다. 그사이 캐시를 껐으면 저장하지 않는다.
func (d dbCache) save(ctx context.Context, s *cacheSlot, m model, alias string, cost money) error {
	_, err := d.db.Exec(ctx, `
		INSERT INTO answer_cache (service_id, team_id, scope, question, embedding, answer, alias, model_id, cost_usd)
		SELECT s.id, $2, $3, $4, $5::text::vector, $6, $7, m.id, $10::text::numeric
		FROM services s, models m
		WHERE s.id = $1 AND s.cache_on AND m.provider = $8 AND m.name = $9
		ON CONFLICT (service_id, team_id, scope, question) DO UPDATE
		SET embedding = EXCLUDED.embedding, answer = EXCLUDED.answer, alias = EXCLUDED.alias,
		    model_id = EXCLUDED.model_id, cost_usd = EXCLUDED.cost_usd, created_at = now()`,
		s.ServiceID, s.TeamID, s.Scope[:], s.Question, vectorText(s.Vector), s.answer.String(), alias, m.Provider, m.Name, cost.String())
	return err
}

func (d dbCache) deleteOld(ctx context.Context) (int64, error) {
	tag, err := d.db.Exec(ctx, `DELETE FROM answer_cache WHERE created_at <= now() - make_interval(days => $1)`, cacheDays)
	return tag.RowsAffected(), err
}

// cacheFields는 저장한 답변을 다시 써도 되는 요청의 항목이다. 도구처럼 여기 없는 항목이 있으면 캐시를 쓰지 않는다.
var cacheFields = []string{
	"model", "messages", "stream", "stream_options", "prism", "n", "max_tokens", "max_completion_tokens",
	"temperature", "top_p", "frequency_penalty", "presence_penalty", "seed", "stop", "reasoning_effort", "response_format",
}

// cacheable은 저장한 답변을 다시 써도 되는 요청이면 질문과, 답을 바꾸는 나머지 내용(scope)을 돌려준다.
func cacheable(req chatRequest) (question string, scope []byte, ok bool) {
	same := map[string]any{}
	for name, value := range req.fields {
		switch {
		case !slices.Contains(cacheFields, name):
			return "", nil, false
		case name == "messages" || name == "stream" || name == "stream_options" || name == "prism":
		default:
			same[name] = value
		}
	}
	var messages []struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	}
	if req.Answers != 1 || json.Unmarshal(req.fields["messages"], &messages) != nil {
		return "", nil, false
	}
	// 앞선 대화가 있으면 같은 질문도 답이 다르다. 지시문 다음에 질문 하나만 있는 요청만 쓴다
	var rules []string
	for i, m := range messages {
		text, isText := plainText(m.Content)
		if !isText {
			return "", nil, false
		}
		if i == len(messages)-1 {
			if m.Role != "user" {
				return "", nil, false
			}
			question = strings.TrimSpace(text)
			break
		}
		if m.Role != "system" && m.Role != "developer" {
			return "", nil, false
		}
		rules = append(rules, m.Role+": "+text)
	}
	if !answersAlike(question) {
		return "", nil, false
	}
	// 참고 자료는 저장하지 않고 비교하는 데만 쓴다. 규정이 바뀌면 scope가 달라져 옛 답변을 쓰지 않는다
	same["rules"], same["references"] = rules, req.Prism.References
	same["task"], same["prompt_version"] = req.Prism.Task, req.Prism.PromptVersion
	scope, err := json.Marshal(same) // 항목 이름 순서로 적으므로 같은 요청이면 항상 같다
	return question, scope, err == nil
}

// plainText는 내용이 글뿐이면 돌려준다. 그림이나 파일이 있으면 false다.
func plainText(raw json.RawMessage) (string, bool) {
	var text string
	if json.Unmarshal(raw, &text) == nil && !isNull(raw) {
		return text, true
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil || len(parts) == 0 {
		return "", false
	}
	for _, p := range parts {
		if p.Type != "text" {
			return "", false
		}
	}
	return extractContentText(raw), true
}
