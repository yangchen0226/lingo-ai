# Stage 1: Build Frontend SPA & Backend TypeScript
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install

COPY tsconfig.json tsconfig.server.json vite.config.ts index.html ./
COPY src ./src
COPY server ./server

RUN npm run build

# Stage 2: Slim Production Runtime
FROM node:20-alpine AS runner
ARG LINGO_EDITION=
ENV LINGO_EDITION=${LINGO_EDITION}
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3100
ENV DATA_DIR=/app/data

COPY package.json package-lock.json* ./
RUN npm install --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
RUN mkdir -p /app/data/storage

EXPOSE 3100
HEALTHCHECK --interval=20s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3100/api/health || exit 1

CMD ["node", "dist/server/index.js"]
