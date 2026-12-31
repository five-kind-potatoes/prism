package main

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

const (
	tempPerMinute = 20              // Redis가 고장 났을 때 서버 한 대가 팀마다 허용하는 분당 요청 수
	tempFor       = 5 * time.Minute // 임시 한도를 쓰는 최대 시간
)

// limits는 팀, 서비스, 키의 한도다. 요청마다 키를 확인할 때 함께 읽는다. 금액은 budget.go에서 확인한다.
type limits struct {
	Budget           money
	Service          *money // 서비스의 한 달 한도. 없으면 nil
	Employee         *money // 직원의 한 달 한도. 없으면 nil
	HasOrg           bool   // 이 팀이나 위 조직 가운데 조직 전체 예산을 정한 곳이 있는지
	OnLimit          string
	LowCostAlias     string
	TeamRPM, TeamTPM int64 // 분당 요청 수와 토큰 수
	KeyRPM, KeyTPM   int64
}

// ticket은 분당 한도에서 요청 하나가 먼저 뺀 토큰이다. 요청이 끝나면 finish로 실제 양에 맞춘다.
type ticket struct {
	caller caller
	second int64 // 토큰을 뺀 시각(초)
	tokens int64
	temp   bool // Redis 없이 임시 한도로 허용했다
}

var (
	errLimitsDown  = errors.New("한도를 확인할 수 없음")
	errTooManyEver = errors.New("요청 하나가 분당 토큰 한도보다 큼")
)

// errTooFast는 분당 한도를 넘었다는 뜻이다.
type errTooFast struct {
	Who  string // 팀, 키, 임시
	Wait int64  // 기다릴 시간(초)
}

func (e errTooFast) Error() string { return e.Who + "의 분당 한도 초과" }

// limiter는 분당 한도를 확인한다. 테스트에서는 가짜를 넣는다.
type limiter interface {
	// take는 요청을 시작할 때 한 번 부른다.
	take(ctx context.Context, c caller, tokens int64) (*ticket, error)
	// finish는 먼저 뺀 토큰을 실제 양으로 바꾼다. tokens가 음수면 사용량을 모르는 것이라 그대로 둔다.
	finish(ctx context.Context, t *ticket, tokens int64)
}

// sharedLimits는 Redis로 분당 한도를 센다. Redis가 비워져도 최근 1분만 잊으므로 피해가 작다.
type sharedLimits struct {
	store *shared

	mu   sync.Mutex
	temp map[int64][]time.Time // 팀별로 최근 1분 동안 임시로 허용한 시각
}

func newSharedLimits(store *shared) *sharedLimits {
	return &sharedLimits{store: store, temp: map[int64][]time.Time{}}
}

func rateKeys(c caller) []string {
	return []string{fmt.Sprintf("prism:{team:%d}:rate", c.OwnerID), fmt.Sprintf("prism:{team:%d}:rate:key:%d", c.OwnerID, c.KeyID)}
}

// takeScript는 팀과 키의 분당 한도를 확인하고 빼는 일을 한 번에 한다. 그 사이에 다른 요청이 끼어들지 못한다.
// 하나라도 넘으면 아무것도 빼지 않는다. 초마다 요청 수(r초)와 토큰 수(t초)를 담고, 최근 60초만 더한다.
var takeScript = redis.NewScript(`
local tokens = tonumber(ARGV[1])
local now = tonumber(redis.call('TIME')[1])

local function wait(key, maxRequests, maxTokens)
  local all, seconds, requests, used = redis.call('HGETALL', key), {}, 0, 0
  for i = 1, #all, 2 do
    local kind, second, n = string.sub(all[i], 1, 1), tonumber(string.sub(all[i], 2)), tonumber(all[i + 1])
    if second <= now - 60 then
      redis.call('HDEL', key, all[i])
    else
      if not seconds[second] then seconds[second] = {r = 0, t = 0} end
      seconds[second][kind] = n
      if kind == 'r' then requests = requests + n else used = used + n end
    end
  end
  for second = now - 59, now do
    if requests + 1 <= maxRequests and used + tokens <= maxTokens then return second - 1 + 60 - now end
    if seconds[second] then
      requests, used = requests - seconds[second].r, used - seconds[second].t
    end
  end
  return 60
end

for i, who in ipairs({'팀', '키'}) do
  local seconds = wait(KEYS[i], tonumber(ARGV[i * 2]), tonumber(ARGV[i * 2 + 1]))
  if seconds > 0 then return {'fast', who, seconds} end
end
for i = 1, #KEYS do
  redis.call('HINCRBY', KEYS[i], 'r' .. now, 1)
  redis.call('HINCRBY', KEYS[i], 't' .. now, tokens)
  redis.call('EXPIRE', KEYS[i], 120)
end
return {'ok', now}
`)

// finishScript는 먼저 뺀 토큰을 실제 양에 맞춘다. 1분이 지나 지워진 것은 그대로 둔다.
var finishScript = redis.NewScript(`
for i = 1, #KEYS do
  if redis.call('HEXISTS', KEYS[i], 't' .. ARGV[1]) == 1 then redis.call('HINCRBY', KEYS[i], 't' .. ARGV[1], ARGV[2]) end
end
return 1
`)

func (l *sharedLimits) take(ctx context.Context, c caller, tokens int64) (*ticket, error) {
	lim := c.Limits
	if tokens > min(lim.TeamTPM, lim.KeyTPM) {
		return nil, errTooManyEver
	}
	t := &ticket{caller: c, tokens: tokens}
	var reply []any
	err := l.store.run(ctx, func(ctx context.Context) (err error) {
		reply, err = takeScript.Run(ctx, l.store.rdb, rateKeys(c), tokens, lim.TeamRPM, lim.TeamTPM, lim.KeyRPM, lim.KeyTPM).Slice()
		return err
	})
	if err != nil {
		t.temp = true
		return t, l.takeTemp(c)
	}
	if reply[0] == "fast" {
		return nil, errTooFast{Who: reply[1].(string), Wait: reply[2].(int64)}
	}
	t.second = reply[1].(int64)
	return t, nil
}

// takeTemp는 Redis가 고장 났을 때 서버 혼자 센 임시 한도로 확인한다. 예산은 DB에서 그대로 확인한다.
func (l *sharedLimits) takeTemp(c caller) error {
	if down, since := l.store.down(); down && since >= tempFor {
		return errLimitsDown
	}
	most := int(min(tempPerMinute, c.Limits.TeamRPM, c.Limits.KeyRPM))
	now := time.Now()

	l.mu.Lock()
	defer l.mu.Unlock()
	recent := l.temp[c.OwnerID]
	for len(recent) > 0 && now.Sub(recent[0]) >= time.Minute {
		recent = recent[1:]
	}
	if len(recent) >= most {
		l.temp[c.OwnerID] = recent
		oldest := recent[len(recent)-most]
		return errTooFast{Who: "임시", Wait: int64(math.Ceil((time.Minute - now.Sub(oldest)).Seconds()))}
	}
	l.temp[c.OwnerID] = append(recent, now)
	return nil
}

func (l *sharedLimits) finish(ctx context.Context, t *ticket, tokens int64) {
	if t.temp || tokens < 0 || tokens == t.tokens {
		return
	}
	// 실패하면 1분 동안 조금 많이 쓴 것으로 남을 뿐이라 다시 시도하지 않는다
	l.store.run(ctx, func(ctx context.Context) error {
		return finishScript.Run(ctx, l.store.rdb, rateKeys(t.caller), t.second, tokens-t.tokens).Err()
	})
}

// watch는 1초마다 Redis가 살아났는지 보고, 살아나면 원래 한도로 돌아간다.
func (l *sharedLimits) watch(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Second):
			l.recover(ctx)
		}
	}
}

func (l *sharedLimits) recover(ctx context.Context) {
	if down, _ := l.store.down(); !down {
		return
	}
	if l.store.try(ctx, func(ctx context.Context) error { return l.store.rdb.Ping(ctx).Err() }) == nil {
		l.store.markUp()
	}
}
