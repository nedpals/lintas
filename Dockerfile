FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
RUN pnpm build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV DATABASE_PATH=/data/lintas.sqlite
RUN corepack enable && apk add --no-cache su-exec
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod
COPY --from=build /app/dist ./dist
COPY docker-entrypoint.sh /usr/local/bin/lintas-entrypoint
RUN chmod +x /usr/local/bin/lintas-entrypoint
EXPOSE 3000
ENTRYPOINT ["lintas-entrypoint"]
CMD ["node", "dist/api/node.js"]
