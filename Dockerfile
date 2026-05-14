FROM node:20-bookworm-slim AS builder
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=optional
COPY tsconfig.json ./
COPY src ./src
RUN npx tsc

FROM node:20-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev --omit=optional && npm rebuild better-sqlite3
COPY --from=builder /app/dist ./dist
RUN useradd --uid 10001 --create-home runner && chown -R runner /app
USER runner
ENTRYPOINT ["node", "dist/index.js"]
