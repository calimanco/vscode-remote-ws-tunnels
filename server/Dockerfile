# The runtime image ships the bundled gateway plus separately built driver
# bundles and no node_modules, so it needs no npm install and no source tree.
# Use --build-arg RWT_DRIVER=docker|kubernetes to ship only one driver.
FROM node:26-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY server/tsconfig.json ./server/tsconfig.json
COPY server/src ./server/src
COPY server/scripts ./server/scripts
COPY server/default.config.mjs ./server/default.config.mjs
RUN npm run bundle:server

FROM build AS drivers
ARG RWT_DRIVER=all
RUN mkdir -p /out/drivers \
    && if [ "$RWT_DRIVER" = "all" ]; then \
        cp /app/server/dist/drivers/*.cjs /out/drivers/; \
        CONFIG_DRIVER=docker; \
    else \
        cp "/app/server/dist/drivers/$RWT_DRIVER.cjs" /out/drivers/; \
        CONFIG_DRIVER="$RWT_DRIVER"; \
    fi \
    && sed "s|kind: './drivers/docker.cjs'|kind: './drivers/${CONFIG_DRIVER}.cjs'|" \
        /app/server/default.config.mjs > /out/default.config.mjs

FROM node:26-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/server/dist/gateway.cjs ./gateway.cjs
COPY --from=drivers /out/drivers ./drivers
COPY --from=drivers /out/default.config.mjs ./default.config.mjs
EXPOSE 8080
CMD ["node", "gateway.cjs", "--config", "/app/default.config.mjs"]
