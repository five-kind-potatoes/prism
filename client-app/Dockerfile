FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install
COPY index.html tsconfig.json vite.config.ts ./
COPY server ./server
COPY src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=80
ENV GATEWAY_URL=http://gateway:80
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
EXPOSE 80
CMD ["node", "server/index.mjs"]
