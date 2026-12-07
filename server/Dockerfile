FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY server/tsconfig.json ./server/tsconfig.json
COPY server/src ./server/src
RUN npx tsc -p server

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=build /app/server/out ./server/out
COPY server/default.config.mjs ./default.config.mjs
EXPOSE 8080
CMD ["node", "server/out/index.js", "--config", "/app/default.config.mjs"]
