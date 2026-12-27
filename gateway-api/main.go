package main

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"os"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
)

func main() {
	ctx := context.Background()

	// 여기서는 주소 형식만 확인한다. 실제 연결은 /health/db, /health/redis에서 확인한다.
	db, err := pgxpool.New(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal("DATABASE_URL 형식이 잘못되었습니다")
	}
	defer db.Close()

	redisURL := os.Getenv("REDIS_URL")
	if redisURL == "" {
		redisURL = "redis://localhost:6379"
	}
	redisOptions, err := redis.ParseURL(redisURL)
	if err != nil {
		log.Fatal("REDIS_URL 형식이 잘못되었습니다")
	}
	cache := redis.NewClient(redisOptions)
	defer cache.Close()

	mux := http.NewServeMux()

	// 서버가 켜져 있는지 확인한다. AWS의 health check가 이 주소로 접속한다.
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok", "service": "gateway-api"})
	})
	mux.HandleFunc("GET /health/db", check("DB", db.Ping))
	mux.HandleFunc("GET /health/redis", check("Redis", func(ctx context.Context) error {
		return cache.Ping(ctx).Err()
	}))

	// 여기부터는 Prism 키가 있어야 한다.
	mux.HandleFunc("GET /v1/key", requireKey(findCallerInDB(db), showKey))

	server := &http.Server{Addr: ":8000", Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	log.Println("gateway-api 시작: 8000번 포트")
	log.Fatal(server.ListenAndServe())
}

// check는 3초 안에 연결되는지 확인하는 주소를 만든다.
func check(name string, ping func(context.Context) error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		if err := ping(ctx); err != nil {
			log.Printf("%s 연결 실패: %v", name, err)
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"detail": name + "에 연결할 수 없습니다"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(body)
}
