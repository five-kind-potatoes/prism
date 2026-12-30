package main

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

var sick = model{Provider: "fake", Name: "fake-model"}

func TestHealthStopsAndReturnsInSteps(t *testing.T) {
	store, redis := newTestStore(t)
	now := time.Now()
	move := func(d time.Duration) { now = now.Add(d); redis.SetTime(now); redis.FastForward(d) }
	move(0)
	var broken atomic.Bool
	probes := make(chan struct{}, 100)
	probe := func(context.Context, model) error {
		probes <- struct{}{}
		if broken.Load() {
			return errors.New("고장")
		}
		return nil
	}
	a, b := newHealth(store, probe), newHealth(store, probe) // 서버 두 대
	report := func(good, bad int) {
		for range good {
			a.report(t.Context(), sick, true)
		}
		for range bad {
			b.report(t.Context(), sick, false)
		}
	}
	expect := func(when string, want int) {
		t.Helper()
		a.tick(t.Context())
		b.tick(t.Context())
		a.checks.Wait()
		b.checks.Wait()
		if pa, pb := a.percent(sick.id()), b.percent(sick.id()); pa != want || pb != want {
			t.Fatalf("%s: 비율 = %d, %d, 기대값 %d", when, pa, pb, want)
		}
	}

	report(0, 9)
	expect("호출이 10번이 안 됨", 100)
	move(61 * time.Second)
	report(9, 9)
	expect("절반만 실패", 100)
	move(61 * time.Second)
	report(0, 9)
	expect("1분 전의 실패는 세지 않음", 100)

	move(61 * time.Second)
	report(0, 9)
	report(1, 0)
	expect("실패가 많았지만 방금 성공", 100)

	broken.Store(true)
	report(0, 1)
	if got := b.percent(sick.id()); got != 0 {
		t.Fatalf("장애를 알린 서버의 비율 = %d", got)
	}
	expect("절반 넘게 실패", 0)
	if models := a.order([]model{sick, {Provider: "p", Name: "other"}}); len(models) != 1 || models[0].Name != "other" {
		t.Errorf("중단된 모델을 골랐다: %v", models)
	}

	// 확인용 질문은 서버가 둘이어도 10초에 한 번만 보낸다
	<-probes
	time.Sleep(50 * time.Millisecond)
	if len(probes) != 0 {
		t.Error("두 서버가 함께 확인했다")
	}
	check := func() {
		move(probeEvery)
		a.check(t.Context(), sick.id())
	}
	check()
	broken.Store(false)
	check()
	check()
	expect("2번 성공", 0)
	broken.Store(true)
	check() // 다시 실패하면 처음부터 센다
	broken.Store(false)
	check()
	check()
	expect("실패 뒤 2번 성공", 0)
	check()
	expect("3번 연속 성공", 10)
	move(59 * time.Second)
	expect("1분이 안 됨", 10)
	move(2 * time.Second)
	expect("1분 뒤", 50)

	report(0, 1)
	expect("복귀 중 실패", 0)
	for range 3 {
		check()
	}
	move(time.Minute)
	expect("다시 1분 뒤", 50)
	move(time.Minute)
	expect("모두 복귀", 100)
}

func TestReturningModelIsLastResort(t *testing.T) {
	h := newHealth(nil, nil)
	h.states[sick.id()] = "10:0:0"
	other := model{Provider: "p", Name: "other"}
	first := 0
	for range 1000 {
		models := h.order([]model{sick, other})
		if len(models) != 2 {
			t.Fatalf("모델 = %v", models)
		}
		if models[0] == sick {
			first++
		}
	}
	if first < 50 || first > 160 {
		t.Errorf("1000번 중 원래 API를 먼저 쓴 횟수 = %d", first)
	}
}
