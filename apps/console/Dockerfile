FROM node:26-slim AS builder

# This image builds from apps/console alone (no workspace around it), so the
# pnpm version comes from this argument, not from the root package.json pin.
# scripts/docker-pnpm-version.test.ts fails when the two differ.
ARG PNPM_VERSION=12.26.0
RUN npm install --global "pnpm@${PNPM_VERSION}"

WORKDIR /app
COPY package.json ./
RUN pnpm install

COPY . .
RUN pnpm run build

FROM node:26-slim AS runner
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

EXPOSE 3000
CMD ["node", "server.js"]
