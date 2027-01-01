package main

import (
	"testing"
	"time"
)

func TestDBAlertsSpikes(t *testing.T) {
	now := time.Date(2027, 1, 20, 3, 0, 0, 0, time.UTC) // 한국은 낮 12시
	tests := []struct {
		name   string
		budget string
		past   []float64 // 어제부터 거꾸로 하루에 쓴 금액
		today  float64
		want   bool
	}{
		{"평소의 세 배", "1000", []float64{2, 2, 2}, 6, true},
		{"평소의 두 배", "1000", []float64{2, 2, 2}, 4, false},
		{"쉬는 날은 평균에서 뺀다", "1000", []float64{0, 0, 4, 4, 0, 4}, 9, false},
		{"너무 적은 금액", "1000", []float64{0.1, 0.1, 0.1}, 0.9, false},
		{"처음 쓰는 팀이 예산의 20%를 씀", "50", nil, 10, true},
		{"처음 쓰는 팀이 조금 씀", "50", nil, 9, false},
		{"처음 쓰는 팀에 예산이 없음", "0", nil, 9, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			b, c := testDB(t)
			if _, err := b.db.Exec(t.Context(), `UPDATE teams SET monthly_budget_usd = $2::numeric WHERE id = $1`, c.TeamID, tt.budget); err != nil {
				t.Fatal(err)
			}
			add := func(at time.Time, usd float64) {
				if _, err := b.db.Exec(t.Context(), `
					INSERT INTO request_logs (id, team_id, api_key_id, model_alias, is_streaming, status_code, latency_ms, budget_usd, created_at)
					VALUES ($1, $2, $3, 'a', false, 200, 1, $4::float8, $5)`, newRequestID(), c.TeamID, c.KeyID, usd, at); err != nil {
					t.Fatal(err)
				}
			}
			for i, usd := range tt.past {
				if usd > 0 {
					add(now.AddDate(0, 0, -i-1), usd)
				}
			}
			add(now.Add(-time.Hour), tt.today)
			for range 2 { // 여러 번 확인해도 하루에 한 번만 남는다
				if err := alertSpikes(t.Context(), b.db, now); err != nil {
					t.Fatal(err)
				}
			}
			var count int
			var service string
			if err := b.db.QueryRow(t.Context(), `SELECT count(*), COALESCE(max(top_service), '') FROM usage_alerts WHERE team_id = $1`, c.TeamID).Scan(&count, &service); err != nil {
				t.Fatal(err)
			}
			if count > 1 || count == 1 != tt.want || tt.want && service != "test" {
				t.Errorf("알림 = %d건, 서비스 = %q", count, service)
			}
		})
	}
}
