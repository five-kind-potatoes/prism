package main

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// sharedTimeout은 Redis를 기다리는 최대 시간이다. 고장 났을 때 답변이 늦어지지 않게 짧게 둔다.
const sharedTimeout = 300 * time.Millisecond

var errSharedDown = errors.New("Redis를 쓸 수 없음")

// shared는 여러 서버가 함께 쓰는 Redis다. 고장 나면 되살아날 때까지 바로 errSharedDown을 돌려준다.
type shared struct {
	rdb *redis.Client

	mu        sync.Mutex
	downSince time.Time // 비어 있으면 정상이다
}

// run은 Redis에 명령을 보낸다. 요청이 취소돼도 셈은 끝내야 하므로 취소와 분리한다.
func (s *shared) run(ctx context.Context, command func(context.Context) error) error {
	if down, _ := s.down(); down {
		return errSharedDown
	}
	return s.try(ctx, command)
}

func (s *shared) try(ctx context.Context, command func(context.Context) error) error {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sharedTimeout)
	defer cancel()
	err := command(ctx)
	if err == nil || errors.Is(err, redis.Nil) {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.downSince.IsZero() {
		s.downSince = time.Now()
		log.Printf("Redis 고장: 임시 한도로 바꿉니다: %v", err)
	}
	return errSharedDown
}

// down은 고장 났는지와, 고장 난 지 얼마나 지났는지 알려준다.
func (s *shared) down() (bool, time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.downSince.IsZero() {
		return false, 0
	}
	return true, time.Since(s.downSince)
}

func (s *shared) markUp() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.downSince.IsZero() {
		log.Printf("Redis 복구: %v 만에 원래 한도로 돌아갑니다", time.Since(s.downSince).Round(time.Second))
		s.downSince = time.Time{}
	}
}
