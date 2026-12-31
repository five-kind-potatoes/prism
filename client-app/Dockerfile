# 저장소 최상위에서 만든다. 연결 프로그램(prism-setup)과 콘솔의 연결 명령어를 함께 쓴다
FROM golang:1.27-alpine AS setup-build
ARG PRISM_GATEWAY_URL=http://localhost:8002
WORKDIR /setup
COPY prism-setup/go.mod ./
COPY prism-setup/*.go prism-setup/ui.html ./
RUN CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath \
    -ldflags "-s -w -X main.defaultGateway=${PRISM_GATEWAY_URL}" \
    -o /out/prism-setup.exe .

FROM node:22-alpine AS build
WORKDIR /app/client-app
COPY client-app/package.json client-app/package-lock.json* ./
RUN npm install
COPY client-app/index.html client-app/tsconfig.json client-app/vite.config.ts ./
COPY client-app/server ./server
COPY client-app/src ./src
COPY console-web/src/toolSetup.ts /app/console-web/src/toolSetup.ts
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=80
ENV GATEWAY_URL=http://gateway:80
COPY --from=build /app/client-app/dist ./dist
COPY --from=build /app/client-app/server ./server
COPY --from=setup-build /out/prism-setup.exe ./setup/prism-setup.exe
EXPOSE 80
CMD ["node", "server/index.mjs"]
