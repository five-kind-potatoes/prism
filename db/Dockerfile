# 1단계: goose를 실행 파일 하나로 만든다. no_* 태그로 쓰지 않는 DB 드라이버를 뺀다
FROM golang:1.27-alpine AS build
RUN CGO_ENABLED=0 go install \
    -tags="no_clickhouse no_libsql no_mssql no_mysql no_sqlite3 no_vertica no_ydb" \
    github.com/pressly/goose/v3/cmd/goose@v3.30.2

# 2단계: goose와 테이블 변경 파일만 담는다
FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /go/bin/goose /goose
COPY migrations /migrations
ENV GOOSE_DRIVER=postgres GOOSE_MIGRATION_DIR=/migrations
ENTRYPOINT ["/goose"]
CMD ["up"]
