package main

import (
	"context"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

const (
	probeEvery   = 10 * time.Second // 중단된 모델에 확인용 질문을 보내는 간격
	probeTimeout = 8 * time.Second  // 간격보다 짧아야 두 서버가 동시에 확인하지 않는다
)

// health는 모델마다 평소, 중단, 복귀 중 어느 상태인지 관리한다. 상태는 Redis에 두어 여러 서버가 함께 쓴다.
// Redis가 고장 나면 마지막으로 본 상태를 그대로 쓴다.
type health struct {
	store *shared
	probe func(ctx context.Context, m model) error // 확인용 질문을 보낸다

	checks sync.WaitGroup // 진행 중인 확인. 테스트에서 끝나기를 기다린다
	mu     sync.Mutex
	states map[string]string // 모델 이름 → 상태. 평소인 모델은 들어 있지 않다
}

const (
	statesKey   = "prism:{health}:states"
	stopped     = "stopped" // 요청을 보내지 않는다
	returning10 = "10"      // 요청의 10%만 보낸다
	returning50 = "50"
)

func newHealth(store *shared, probe func(context.Context, model) error) *health {
	return &health{store: store, probe: probe, states: map[string]string{}}
}

func (m model) id() string { return m.Provider + "/" + m.Name }

// healthKeys는 모델의 상태를 담는 곳이다. states는 "상태:바뀐 시각(초):확인 성공 횟수"를 담는다.
func healthKeys(id string) []string {
	return []string{statesKey, "prism:{health}:calls:" + id}
}

// reportScript는 호출 결과를 세고 새 상태를 돌려준다. 최근 1분에 10번 이상 호출해 절반 넘게 실패하면 중단한다.
// 방금 성공했다면 살아난 것이므로, 지난 실패가 많이 남아 있어도 중단하지 않는다.
// 복귀 중에는 한 번만 실패해도 다시 중단한다.
var reportScript = redis.NewScript(`
local now = tonumber(redis.call('TIME')[1])
local state = redis.call('HGET', KEYS[1], ARGV[1])
if state then
  if string.sub(state, 1, 7) ~= 'stopped' and ARGV[2] == 'bad' then
    state = 'stopped:' .. now .. ':0'
    redis.call('HSET', KEYS[1], ARGV[1], state)
  end
  return state
end
redis.call('HINCRBY', KEYS[2], ARGV[2] .. now, 1)
redis.call('EXPIRE', KEYS[2], 120)
local all, good, bad = redis.call('HGETALL', KEYS[2]), 0, 0
for i = 1, #all, 2 do
  local kind, second = string.match(all[i], '^(%a+)(%d+)$')
  if tonumber(second) <= now - 60 then redis.call('HDEL', KEYS[2], all[i])
  elseif kind == 'bad' then bad = bad + tonumber(all[i + 1])
  else good = good + tonumber(all[i + 1]) end
end
if ARGV[2] == 'good' or good + bad < 10 or bad <= good then return '' end
redis.call('DEL', KEYS[2])
state = 'stopped:' .. now .. ':0'
redis.call('HSET', KEYS[1], ARGV[1], state)
return state
`)

// probedScript는 확인 결과를 센다. 3번 연속 성공하면 요청의 10%부터 되돌린다.
var probedScript = redis.NewScript(`
local now = tonumber(redis.call('TIME')[1])
local state = redis.call('HGET', KEYS[1], ARGV[1])
if not state then return '' end
local name, since, count = string.match(state, '^(%w+):(%d+):(%d+)$')
if name ~= 'stopped' then return state end
if ARGV[2] == 'good' then count = tonumber(count) + 1 else count = 0 end
if count >= 3 then state = '10:' .. now .. ':0' else state = 'stopped:' .. since .. ':' .. count end
redis.call('HSET', KEYS[1], ARGV[1], state)
return state
`)

// advanceScript는 1분 동안 문제가 없으면 10% → 50% → 100%로 늘린다. 100%면 상태를 지운다.
var advanceScript = redis.NewScript(`
local now = tonumber(redis.call('TIME')[1])
local state = redis.call('HGET', KEYS[1], ARGV[1])
if not state then return '' end
local name, since = string.match(state, '^(%w+):(%d+):')
if name == 'stopped' or now - tonumber(since) < 60 then return state end
if name == '10' then
  state = '50:' .. now .. ':0'
  redis.call('HSET', KEYS[1], ARGV[1], state)
  return state
end
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2])
return ''
`)

// percent는 이 모델에 보낼 요청의 비율이다. 테스트처럼 h가 없으면 늘 평소 상태로 본다.
func (h *health) percent(id string) int {
	if h == nil {
		return 100
	}
	h.mu.Lock()
	state := h.states[id]
	h.mu.Unlock()
	name, _, _ := strings.Cut(state, ":")
	switch name {
	case "":
		return 100
	case stopped:
		return 0
	}
	percent, _ := strconv.Atoi(name)
	return percent
}

// order는 보낼 모델을 순서대로 고른다. 중단된 모델은 뺀다.
// 복귀 중인 모델은 정한 비율만큼만 제자리에 두고, 나머지 요청에서는 다른 모델이 모두 실패했을 때만 쓴다.
func (h *health) order(models []model) []model {
	var first, last []model
	for _, m := range models {
		switch percent := h.percent(m.id()); {
		case percent == 0:
		case rand.IntN(100) < percent:
			first = append(first, m)
		default:
			last = append(last, m)
		}
	}
	return append(first, last...)
}

// report는 호출 결과를 알린다.
func (h *health) report(ctx context.Context, m model, ok bool) {
	if h == nil {
		return
	}
	h.update(ctx, reportScript, m.id(), result(ok))
}

func result(ok bool) string {
	if ok {
		return "good"
	}
	return "bad"
}

func (h *health) update(ctx context.Context, script *redis.Script, id string, args ...any) {
	var state string
	err := h.store.run(ctx, func(ctx context.Context) (err error) {
		state, err = script.Run(ctx, h.store.rdb, healthKeys(id), append([]any{id}, args...)...).Text()
		return err
	})
	if err == nil {
		h.remember(id, state)
	}
}

func (h *health) remember(id, state string) {
	h.mu.Lock()
	before := h.states[id]
	if state == "" {
		delete(h.states, id)
	} else {
		h.states[id] = state
	}
	h.mu.Unlock()
	was, _, _ := strings.Cut(before, ":")
	if now, _, _ := strings.Cut(state, ":"); now != was {
		log.Printf("모델 상태 변경: %s %s → %s", id, stateName(before), stateName(state))
	}
}

func stateName(state string) string {
	switch name, _, _ := strings.Cut(state, ":"); name {
	case "":
		return "평소"
	case stopped:
		return "중단"
	default:
		return "복귀 중 " + name + "%"
	}
}

// watch는 1초마다 다른 서버가 바꾼 상태를 읽고, 중단된 모델을 확인하고, 복귀 비율을 늘린다.
func (h *health) watch(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
			h.tick(ctx)
		}
	}
}

func (h *health) tick(ctx context.Context) {
	var all map[string]string
	if h.store.run(ctx, func(ctx context.Context) (err error) {
		all, err = h.store.rdb.HGetAll(ctx, statesKey).Result()
		return err
	}) != nil {
		return
	}
	h.mu.Lock()
	for id := range h.states {
		if _, ok := all[id]; !ok {
			all[id] = "" // 다른 서버가 평소로 되돌렸다
		}
	}
	h.mu.Unlock()

	for id, state := range all {
		h.remember(id, state)
		if name, _, _ := strings.Cut(state, ":"); name == stopped {
			h.checks.Go(func() { h.check(ctx, id) })
		} else if state != "" {
			h.update(ctx, advanceScript, id)
		}
	}
}

// check는 중단된 모델에 확인용 질문을 보낸다. 서버가 여러 대여도 10초에 한 번만 보낸다.
func (h *health) check(ctx context.Context, id string) {
	mine := false
	if h.store.run(ctx, func(ctx context.Context) (err error) {
		mine, err = h.store.rdb.SetNX(ctx, "prism:{health}:probe:"+id, 1, probeEvery).Result()
		return err
	}) != nil || !mine {
		return
	}
	provider, name, _ := strings.Cut(id, "/")
	probeCtx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	err := h.probe(probeCtx, model{Provider: provider, Name: name})
	log.Printf("모델 확인: %s 정상=%t", id, err == nil)
	h.update(ctx, probedScript, id, result(err == nil))
}

// probe는 짧은 질문을 보내 정상으로 답하는지 본다. 고객의 질문은 쓰지 않는다.
func (g *gateway) probe(ctx context.Context, m model) error {
	p, key, failed := g.connect(ctx, m)
	if failed != nil {
		return failed
	}
	req, err := parseChat([]byte(`{"model":"probe","messages":[{"role":"user","content":"1+1은?"}],"max_completion_tokens":100}`))
	if err != nil {
		return err
	}
	out, _, _, err := p.newRequest(m, req, key)
	if err != nil {
		return err
	}
	resp, err := g.clientFor(p).Do(out.WithContext(ctx))
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return &failure{status: resp.StatusCode, code: "provider_error"}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return err
	}
	_, _, err = p.readAnswer(body)
	return err
}

// showModels는 등록된 모델의 상태를 보여준다.
func showModels(db *pgxpool.Pool, h *health) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		rows, _ := db.Query(ctx, `SELECT provider || '/' || name FROM models ORDER BY 1`)
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			log.Printf("모델 목록 확인 실패: %v", err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"detail": "DB에 연결할 수 없습니다"})
			return
		}
		list := []object{}
		for _, id := range ids {
			h.mu.Lock()
			state := h.states[id]
			h.mu.Unlock()
			list = append(list, object{"model": id, "state": stateName(state)})
		}
		writeJSON(w, http.StatusOK, list)
	}
}
