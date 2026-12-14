FROM node:26.15.0-bookworm-slim AS base
WORKDIR /app

FROM base AS install
RUN npm install -g npm@12.2.3
COPY package.json package-lock.json ./

FROM install AS build
RUN npm ci
COPY tsconfig*.json .oxlintrc.json .oxfmtrc.json ./
COPY src/ src/
COPY test/ test/
RUN npm run typecheck && npm run lint && npm run format:check && npm test && npm run build

FROM install AS production
RUN npm ci --omit=dev

FROM base AS runtime
ENV NODE_ENV=production HOST=0.0.0.0
COPY --from=production /app/node_modules node_modules/
COPY --from=build --chmod=0644 /app/package.json ./
COPY --from=build /app/dist dist/
USER node
EXPOSE 9200
CMD ["node", "dist/index.js"]
