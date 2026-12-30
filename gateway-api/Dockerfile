# 1단계: Go 코드를 실행 파일 하나로 만든다
FROM golang:1.27-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /gateway-api .

# 2단계: 실행 파일만 담는다. Go 도구가 빠져서 이미지가 작다
FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /gateway-api /gateway-api
CMD ["/gateway-api"]
