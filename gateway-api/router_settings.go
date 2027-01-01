package main

import (
	"context"
	"log"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// routerSettings는 콘솔의 Auto Router 화면에서 바꾸는 값이다.
type routerSettings struct {
	IsOn          bool
	FastThreshold *float64 // 비어 있으면 라우터의 기본 판단을 쓴다
}

type loadRouterSettings func(ctx context.Context) (routerSettings, error)

func loadRouterSettingsInDB(db *pgxpool.Pool) loadRouterSettings {
	return func(ctx context.Context) (s routerSettings, err error) {
		err = db.QueryRow(ctx, `SELECT is_on, fast_threshold FROM router_settings`).Scan(&s.IsOn, &s.FastThreshold)
		return
	}
}

// withSettings는 콘솔의 설정을 요청마다 읽어 적용한다. 읽지 못하면 설정이 없는 것처럼 동작한다.
func withSettings(next routeModel, load loadRouterSettings, fastAlias, smartAlias string) routeModel {
	return func(ctx context.Context, req chatRequest) routeDecision {
		loadCtx, cancel := context.WithTimeout(ctx, time.Second)
		s, err := load(loadCtx)
		cancel()
		if err != nil {
			log.Printf("라우터 설정을 읽지 못해 기본값을 씁니다: %v", err)
			return next(ctx, req)
		}
		if !s.IsOn {
			return routeDecision{Alias: smartAlias, Difficulty: "hard", Reason: "router_off"}
		}
		d := next(ctx, req)
		if s.FastThreshold != nil && d.LearnedAlias != "" {
			d.Threshold = s.FastThreshold
		}
		// 학습한 라우터의 판단대로 보낼 때만 기준값을 바꾼다. 규칙과 기록만 방식은 그대로다
		if s.FastThreshold == nil || d.Reason != "learned_router" {
			return d
		}
		d.Alias, d.Difficulty = smartAlias, "hard"
		if d.LearnedScore >= *s.FastThreshold {
			d.Alias, d.Difficulty = fastAlias, "easy"
		}
		return d
	}
}
