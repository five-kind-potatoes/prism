FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN npm run build

FROM nginx:1.29-alpine
# 켜질 때 ${ADMIN_TOKEN}만 환경 변수의 값으로 바꾼다. nginx의 $host 같은 변수는 그대로 둔다
ENV NGINX_ENVSUBST_FILTER=^ADMIN_TOKEN$
COPY nginx.conf /etc/nginx/templates/default.conf.template
COPY --from=build /app/dist /usr/share/nginx/html
