FROM golang:1.27-alpine AS build
WORKDIR /src
COPY . .
RUN CGO_ENABLED=0 go build -o /fake-company .

FROM gcr.io/distroless/static-debian13:nonroot
COPY --from=build /fake-company /fake-company
CMD ["/fake-company"]
