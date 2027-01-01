package main

import (
	"context"
	"log"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// 팀의 하루 사용액이 아래 기준을 넘으면 "갑자기 늘었다"고 알린다.
// 80% 알림은 한 달 합계만 보므로, 키가 새거나 프로그램이 되풀이해 불러도 예산의 80%를 쓸 때까지 모른다.
const (
	spikeTimes   = 3   // 평소 하루의 몇 배
	spikeMinDays = 3   // 쓴 날이 이보다 적으면 평소를 알 수 없다
	spikeBudget  = 20  // 평소를 모르면 하루에 한 달 예산의 몇 %
	spikeMinUSD  = 1.0 // 이보다 적게 쓴 날은 알리지 않는다

	usageEvery = 5 * time.Minute
)

// watchUsage는 5분마다 오늘 쓴 금액을 확인한다. 서버가 여러 대여도 팀마다 하루에 한 번만 남는다.
func watchUsage(ctx context.Context, db *pgxpool.Pool) {
	for {
		if err := alertSpikes(ctx, db, time.Now()); err != nil && ctx.Err() == nil {
			log.Printf("갑자기 늘어난 사용량 확인 실패: %v", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(usageEvery):
		}
	}
}

// alertSpikes는 오늘(한국 시각) 쓴 금액을 지난 14일 가운데 쓴 날의 하루 평균과 비교한다.
// 쉬는 날은 평균에 넣지 않는다. 넣으면 월요일마다 알림이 온다.
func alertSpikes(ctx context.Context, db *pgxpool.Pool, now time.Time) error {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	y, m, d := now.In(korea).Date()
	today := time.Date(y, m, d, 0, 0, 0, 0, korea)
	rows, err := db.Query(ctx, `
		WITH today AS (
			SELECT t.id, t.name, t.monthly_budget_usd AS budget, u.used
			FROM teams t CROSS JOIN LATERAL (
				SELECT sum(budget_usd) AS used FROM request_logs
				WHERE team_id = t.id AND created_at >= $1 AND created_at < $2
			) u
			WHERE u.used >= $4::float8
		), compared AS (
			SELECT today.*, CASE WHEN past.days >= $6 THEN past.average END AS usual
			FROM today CROSS JOIN LATERAL (
				SELECT count(*) AS days, avg(used) AS average FROM (
					SELECT sum(budget_usd) AS used FROM request_logs
					WHERE team_id = today.id AND created_at >= $3 AND created_at < $1
					GROUP BY (created_at AT TIME ZONE 'Asia/Seoul')::date
					HAVING sum(budget_usd) > 0
				) each_day
			) past
		), saved AS (
			INSERT INTO usage_alerts (team_id, day, used_usd, usual_usd, top_service, top_usd)
			SELECT c.id, $8::date, c.used, c.usual, top.name, top.used
			FROM compared c LEFT JOIN LATERAL (
				SELECT COALESCE(s.name, k.name) AS name, sum(r.budget_usd) AS used
				FROM request_logs r JOIN api_keys k ON k.id = r.api_key_id LEFT JOIN services s ON s.id = k.service_id
				WHERE r.team_id = c.id AND r.created_at >= $1 AND r.created_at < $2
				GROUP BY 1 ORDER BY 2 DESC NULLS LAST LIMIT 1
			) top ON true
			WHERE CASE WHEN c.usual IS NOT NULL THEN c.used >= c.usual * $5
			           ELSE c.budget > 0 AND c.used * 100 >= c.budget * $7 END
			ON CONFLICT DO NOTHING
			RETURNING team_id, used_usd, usual_usd
		)
		SELECT t.name, round(s.used_usd, 2)::text, COALESCE(round(s.usual_usd, 2)::text, '모름')
		FROM saved s JOIN teams t ON t.id = s.team_id`,
		today, today.AddDate(0, 0, 1), today.AddDate(0, 0, -14), spikeMinUSD, spikeTimes, spikeMinDays, spikeBudget, today.Format(time.DateOnly))
	if err != nil {
		return err
	}
	var name, used, usual string
	_, err = pgx.ForEachRow(rows, []any{&name, &used, &usual}, func() error {
		log.Printf("사용량 알림: 팀 %q이 오늘 $%s를 썼습니다. 평소 하루 $%s", name, used, usual)
		return nil
	})
	return err
}
