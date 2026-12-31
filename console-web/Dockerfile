FROM golang:1.27-alpine AS setup-build
ARG PRISM_GATEWAY_URL=http://localhost:8002
ARG PRISM_CONSOLE_URL=http://localhost:3001
WORKDIR /setup
COPY prism-setup/go.mod ./
COPY prism-setup/*.go prism-setup/ui.html ./
RUN CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath \
    -ldflags "-s -w -X main.defaultGateway=${PRISM_GATEWAY_URL} -X main.defaultConsole=${PRISM_CONSOLE_URL}" \
    -o /out/prism-setup.exe .

FROM node:24-alpine AS build
WORKDIR /app
COPY console-web/package.json console-web/package-lock.json ./
RUN npm ci
COPY console-web/index.html console-web/tsconfig.json console-web/vite.config.ts ./
COPY console-web/src ./src
RUN npm run build

FROM nginx:1.29-alpine
COPY console-web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY --from=setup-build /out/prism-setup.exe /usr/share/nginx/html/downloads/prism-setup.exe
