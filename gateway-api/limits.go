package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

const (
	tempPerMinute = 20              // Redis가 고장 났을 때 서버 한 대가 팀마다 허용하는 분당 요청 수
	tempFor       = 5 * time.Minute // 임시 한도를 쓰는 최대 시간
	alertPercent  = 80
)

// 예산을 넘을 때의 처리 방식
const (
	onLimitBlock     = "block"
	onLimitDowngrade = "downgrade"
)

// limits는 팀과 키의 한도다. 요청마다 키를 확인할 때 함께 읽는다.
type limits struct {
	Budget           money
	OnLimit          string
	LowCostAlias     string
	TeamRPM, TeamTPM int64 // 분당 요청 수와 토큰 수
	KeyRPM, KeyTPM   int64
}

// hold는 요청 하나를 위해 먼저 빼 둔 금액과 토큰이다. 요청이 끝나면 settle로 정산한다.
type hold struct {
	Amount money

	caller caller
	month  time.Time // 예산을 뺀 달. 답변 도중 달이 바뀌어도 시작한 달에서 정산한다
	gen    string    // 예산을 센 장부의 번호. Redis가 비워져 장부를 새로 만들면 달라진다
	second int64     // 토큰을 뺀 시각(초)
	tokens int64
	temp   bool // Redis 없이 임시 한도로 허용했다
}

var (
	errOverBudget  = errors.New("예산 초과")
	errLimitsDown  = errors.New("한도를 확인할 수 없음")
	errTooManyEver = errors.New("요청 하나가 분당 토큰 한도보다 큼")
)

// errTooFast는 분당 한도를 넘었다는 뜻이다.
type errTooFast struct {
	Who  string // 팀, 키, 임시
	Wait int64  // 기다릴 시간(초)
}

func (e errTooFast) Error() string { return e.Who + "의 분당 한도 초과" }

// limiter는 한도를 확인하고 정산한다. 테스트에서는 가짜를 넣는다.
type limiter interface {
	// reserve는 요청을 시작할 때 한 번 부른다. force면 예산을 넘어도 뺀다.
	reserve(ctx context.Context, c caller, amount money, tokens int64, force bool) (*hold, error)
	// extend는 재시도나 대체 API 때문에 금액이 더 필요할 때 더 뺀다.
	extend(ctx context.Context, h *hold, more money, force bool) error
	// settle은 빼 둔 금액을 실제 금액으로 바꾼다. 요청 기록을 저장한 뒤에 부른다. tokens가 음수면 사용량을 모르는 것이다.
	settle(ctx context.Context, h *hold, charged money, tokens int64)
}

// sharedLimits는 Redis로 한도를 센다. 최종 장부는 DB의 요청 기록이다.
type sharedLimits struct {
	store *shared
	spent func(ctx context.Context, team int64, month time.Time) (money, error) // DB에 기록된 그 달의 사용액
	alert func(ctx context.Context, c caller, month time.Time, spent money) error

	mu      sync.Mutex
	temp    map[int64][]time.Time // 팀별로 최근 1분 동안 임시로 허용한 시각
	unsaved map[ledger][]*hold    // Redis에 정산하지 못한 것. 복구되면 DB 기록으로 맞춘다
	alerted map[string]bool       // 이미 알린 팀, 달, 예산
}

// ledger는 팀 하나의 한 달 장부다.
type ledger struct {
	team  int64
	month time.Time
}

func newSharedLimits(store *shared, db *pgxpool.Pool) *sharedLimits {
	return &sharedLimits{
		store: store, spent: spentInDB(db), alert: alertInDB(db),
		temp: map[int64][]time.Time{}, unsaved: map[ledger][]*hold{}, alerted: map[string]bool{},
	}
}

var korea = time.FixedZone("KST", 9*60*60)

func monthOf(t time.Time) time.Time {
	t = t.In(korea)
	return time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, korea)
}

func (l ledger) key() string {
	return fmt.Sprintf("prism:{team:%d}:budget:%s", l.team, l.month.Format("2006-01"))
}

func rateKeys(c caller) (team, key string) {
	return fmt.Sprintf("prism:{team:%d}:rate", c.TeamID), fmt.Sprintf("prism:{team:%d}:rate:key:%d", c.TeamID, c.KeyID)
}

// reserveScript는 분당 한도와 예산을 확인하고 빼는 일을 한 번에 한다. 그 사이에 다른 요청이 끼어들지 못한다.
// 하나라도 넘으면 아무것도 빼지 않는다. 장부(KEYS[1])는 spent(정산한 금액), held(빼 둔 금액), gen(장부 번호)을 담는다.
// 분당 한도(KEYS[2], KEYS[3])는 초마다 요청 수(r초)와 토큰 수(t초)를 담고, 최근 60초만 더한다.
var reserveScript = redis.NewScript(`
local amount, budget, force, tokens = tonumber(ARGV[1]), tonumber(ARGV[2]), ARGV[3] == '1', tonumber(ARGV[4])
local book = redis.call('HMGET', KEYS[1], 'spent', 'held', 'gen')
if not book[1] then return {'empty'} end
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

if #KEYS == 3 then
  for i, who in ipairs({'팀', '키'}) do
    local seconds = wait(KEYS[i + 1], tonumber(ARGV[3 + i * 2]), tonumber(ARGV[4 + i * 2]))
    if seconds > 0 then return {'fast', who, seconds} end
  end
end
if not force and tonumber(book[1]) + tonumber(book[2]) + amount > budget then return {'over'} end

redis.call('HINCRBY', KEYS[1], 'held', amount)
for i = 2, #KEYS do
  redis.call('HINCRBY', KEYS[i], 'r' .. now, 1)
  redis.call('HINCRBY', KEYS[i], 't' .. now, tokens)
  redis.call('EXPIRE', KEYS[i], 120)
end
return {'ok', book[3], now}
`)

// openScript는 비어 있는 장부를 DB 기록으로 만든다. 다른 서버가 먼저 만들었으면 그대로 둔다.
var openScript = redis.NewScript(`
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('HSET', KEYS[1], 'spent', ARGV[1], 'held', 0, 'gen', ARGV[2])
  redis.call('EXPIRE', KEYS[1], 3456000)
end
return 1
`)

// settleScript는 빼 둔 금액을 실제 금액으로 바꾼다. 장부가 바뀌었으면 -1을 돌려준다.
var settleScript = redis.NewScript(`
for i = 2, #KEYS do
  if redis.call('HEXISTS', KEYS[i], 't' .. ARGV[4]) == 1 then redis.call('HINCRBY', KEYS[i], 't' .. ARGV[4], ARGV[5]) end
end
if redis.call('HGET', KEYS[1], 'gen') ~= ARGV[1] then return -1 end
redis.call('HINCRBY', KEYS[1], 'held', -tonumber(ARGV[2]))
return redis.call('HINCRBY', KEYS[1], 'spent', ARGV[3])
`)

// syncScript는 정산하지 못한 금액을 풀고, 사용액을 DB 기록과 맞춘다. 여러 번 실행해도 결과가 같다.
// 장부가 없으면 다음 요청이 DB 기록으로 새로 만든다.
var syncScript = redis.NewScript(`
local book = redis.call('HMGET', KEYS[1], 'spent', 'gen')
if not book[1] then return -1 end
for i = 2, #ARGV, 2 do
  if ARGV[i] == book[2] then redis.call('HINCRBY', KEYS[1], 'held', -tonumber(ARGV[i + 1])) end
end
if tonumber(ARGV[1]) > tonumber(book[1]) then redis.call('HSET', KEYS[1], 'spent', ARGV[1]) end
return redis.call('HGET', KEYS[1], 'spent')
`)

func (l *sharedLimits) reserve(ctx context.Context, c caller, amount money, tokens int64, force bool) (*hold, error) {
	if tokens > min(c.Limits.TeamTPM, c.Limits.KeyTPM) {
		return nil, errTooManyEver
	}
	h := &hold{caller: c, month: monthOf(time.Now()), tokens: tokens}
	err := l.take(ctx, h, amount, force, true)
	if errors.Is(err, errSharedDown) {
		err = l.reserveTemp(ctx, h, amount, force)
	}
	if err != nil {
		return nil, err
	}
	return h, nil
}

func (l *sharedLimits) extend(ctx context.Context, h *hold, more money, force bool) error {
	if !h.temp {
		if err := l.take(ctx, h, more, force, false); !errors.Is(err, errSharedDown) {
			return err
		}
	}
	return l.takeTemp(ctx, h, more, force)
}

// take는 Redis에서 확인하고 뺀다. withRate면 분당 한도도 확인한다.
func (l *sharedLimits) take(ctx context.Context, h *hold, amount money, force, withRate bool) error {
	book := ledger{h.caller.TeamID, h.month}
	keys := []string{book.key()}
	if withRate {
		team, key := rateKeys(h.caller)
		keys = append(keys, team, key)
	}
	lim := h.caller.Limits
	for range 3 {
		var reply []any
		err := l.store.run(ctx, func(ctx context.Context) (err error) {
			reply, err = reserveScript.Run(ctx, l.store.rdb, keys, int64(amount), int64(lim.Budget), force, h.tokens,
				lim.TeamRPM, lim.TeamTPM, lim.KeyRPM, lim.KeyTPM).Slice()
			return err
		})
		if err != nil {
			return err
		}
		switch reply[0] {
		case "ok":
			gen := reply[1].(string)
			if h.gen != "" && h.gen != gen {
				h.Amount = 0 // 장부가 새로 만들어져 전에 빼 둔 금액은 사라졌다
			}
			h.gen, h.Amount = gen, h.Amount+amount
			if withRate {
				h.second = reply[2].(int64)
			}
			return nil
		case "over":
			return errOverBudget
		case "fast":
			return errTooFast{Who: reply[1].(string), Wait: reply[2].(int64)}
		}
		// 장부가 없다. 새 달이거나 Redis의 내용이 사라졌다
		spent, err := l.readSpent(ctx, book)
		if err != nil {
			return errLimitsDown
		}
		if err := l.store.run(ctx, func(ctx context.Context) error {
			return openScript.Run(ctx, l.store.rdb, keys[:1], int64(spent), newRequestID()).Err()
		}); err != nil {
			return err
		}
	}
	return errLimitsDown
}

// reserveTemp는 Redis가 고장 났을 때 서버 혼자 센 임시 한도로 확인한다.
func (l *sharedLimits) reserveTemp(ctx context.Context, h *hold, amount money, force bool) error {
	if down, since := l.store.down(); down && since >= tempFor {
		return errLimitsDown
	}
	if err := l.takeTemp(ctx, h, amount, force); err != nil {
		return err
	}
	lim := h.caller.Limits
	most := int(min(tempPerMinute, lim.TeamRPM, lim.KeyRPM))
	now := time.Now()

	l.mu.Lock()
	defer l.mu.Unlock()
	recent := l.temp[h.caller.TeamID]
	for len(recent) > 0 && now.Sub(recent[0]) >= time.Minute {
		recent = recent[1:]
	}
	if len(recent) >= most {
		l.temp[h.caller.TeamID] = recent
		oldest := recent[len(recent)-most]
		return errTooFast{Who: "임시", Wait: int64(math.Ceil((time.Minute - now.Sub(oldest)).Seconds()))}
	}
	l.temp[h.caller.TeamID] = append(recent, now)
	return nil
}

// takeTemp는 DB 기록으로 예산이 남았는지 본다. 답변 중인 요청은 보이지 않아 조금 넘을 수 있다.
func (l *sharedLimits) takeTemp(ctx context.Context, h *hold, amount money, force bool) error {
	if !force {
		spent, err := l.readSpent(ctx, ledger{h.caller.TeamID, h.month})
		if err != nil {
			return errLimitsDown
		}
		if spent+h.Amount+amount > h.caller.Limits.Budget {
			return errOverBudget
		}
	}
	h.temp = true
	return nil
}

func (l *sharedLimits) readSpent(ctx context.Context, book ledger) (money, error) {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	spent, err := l.spent(ctx, book.team, book.month)
	if err != nil {
		log.Printf("사용액 확인 실패: team=%d: %v", book.team, err)
	}
	return spent, err
}

func (l *sharedLimits) settle(ctx context.Context, h *hold, charged money, tokens int64) {
	book := ledger{h.caller.TeamID, h.month}
	if !h.temp {
		change := int64(0)
		if tokens >= 0 {
			change = tokens - h.tokens
		}
		team, key := rateKeys(h.caller)
		var spent int64
		err := l.store.run(ctx, func(ctx context.Context) (err error) {
			spent, err = settleScript.Run(ctx, l.store.rdb, []string{book.key(), team, key},
				h.gen, int64(h.Amount), int64(charged), h.second, change).Int64()
			return err
		})
		if err == nil && spent >= 0 {
			l.alertIfNeeded(ctx, h.caller, h.month, money(spent))
			return
		}
	}
	// 기록은 이미 DB에 있다. 복구되면 syncAll이 DB 기록으로 맞춘다
	l.mu.Lock()
	defer l.mu.Unlock()
	l.unsaved[book] = append(l.unsaved[book], h)
}

// syncAll은 Redis에 정산하지 못한 팀의 사용액을 DB 기록과 맞춘다.
func (l *sharedLimits) syncAll(ctx context.Context) error {
	l.mu.Lock()
	waiting := l.unsaved
	l.unsaved = map[ledger][]*hold{}
	l.mu.Unlock()

	var failed error
	for book, holds := range waiting {
		spent, err := l.readSpent(ctx, book)
		if err == nil {
			args := []any{int64(spent)}
			for _, h := range holds {
				args = append(args, h.gen, int64(h.Amount))
			}
			var total int64
			err = l.store.try(ctx, func(ctx context.Context) (err error) {
				total, err = syncScript.Run(ctx, l.store.rdb, []string{book.key()}, args...).Int64()
				return err
			})
			if err == nil {
				l.alertIfNeeded(ctx, holds[len(holds)-1].caller, book.month, max(money(total), spent))
				continue
			}
		}
		failed = err
		l.mu.Lock()
		l.unsaved[book] = append(l.unsaved[book], holds...)
		l.mu.Unlock()
	}
	return failed
}

// watch는 1초마다 Redis가 살아났는지 보고, 밀린 정산을 맞춘 뒤 원래 한도로 돌아간다.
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
	down, _ := l.store.down()
	if down {
		if l.store.try(ctx, func(ctx context.Context) error { return l.store.rdb.Ping(ctx).Err() }) != nil {
			return
		}
	}
	if l.syncAll(ctx) == nil && down {
		l.store.markUp()
	}
}

// alertIfNeeded는 사용액이 예산의 80%를 넘으면 한 번만 알린다.
func (l *sharedLimits) alertIfNeeded(ctx context.Context, c caller, month time.Time, spent money) {
	budget := c.Limits.Budget
	if budget == 0 || spent*100 < budget*alertPercent {
		return
	}
	name := fmt.Sprintf("%d/%s/%d", c.TeamID, month.Format("2006-01"), budget)
	l.mu.Lock()
	done := l.alerted[name]
	l.alerted[name] = true
	l.mu.Unlock()
	if done {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
	defer cancel()
	if err := l.alert(ctx, c, month, spent); err != nil {
		log.Printf("예산 알림 저장 실패: team=%d: %v", c.TeamID, err)
		l.mu.Lock()
		delete(l.alerted, name) // 다음 요청에서 다시 알린다
		l.mu.Unlock()
	}
}

func spentInDB(db *pgxpool.Pool) func(context.Context, int64, time.Time) (money, error) {
	return func(ctx context.Context, team int64, month time.Time) (money, error) {
		var spent money
		err := db.QueryRow(ctx, `
			SELECT (COALESCE(sum(budget_usd), 0) * 100000000)::bigint FROM request_logs
			WHERE team_id = $1 AND created_at >= $2 AND created_at < $3`,
			team, month, month.AddDate(0, 1, 0)).Scan(&spent)
		return spent, err
	}
}

func alertInDB(db *pgxpool.Pool) func(context.Context, caller, time.Time, money) error {
	return func(ctx context.Context, c caller, month time.Time, spent money) error {
		saved, err := db.Exec(ctx, `
			INSERT INTO budget_alerts (team_id, month, budget_usd, used_usd)
			VALUES ($1, $2::date, $3::numeric, $4::numeric) ON CONFLICT DO NOTHING`,
			c.TeamID, month.Format(time.DateOnly), c.Limits.Budget.String(), spent.String())
		if err == nil && saved.RowsAffected() > 0 { // 서버가 여러 대여도 한 번만 남긴다
			log.Printf("예산 알림: 팀 %q이 이번 달 예산 $%s의 %d%%를 넘었습니다. 지금까지 $%s", c.Team, c.Limits.Budget, alertPercent, spent)
		}
		return err
	}
}
