FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @revagent/api --ignore-scripts
COPY apps/api apps/api
RUN npm run build --workspace @revagent/api

FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN npm ci --workspace @revagent/api --omit=dev --ignore-scripts

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/api/drizzle apps/api/drizzle
COPY apps/api/package.json apps/api/
WORKDIR /app/apps/api
USER node
EXPOSE 8000
CMD ["sh", "-c", "node dist/scripts/migrate.js && node dist/server.js"]
