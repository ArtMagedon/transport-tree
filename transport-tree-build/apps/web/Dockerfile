FROM node:22-alpine AS build
WORKDIR /app
COPY package.json ./package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY packages/graph-engine/package.json ./packages/graph-engine/package.json
COPY packages/graph-engine ./packages/graph-engine
COPY apps/web ./apps/web
RUN npm install --workspace @transport-tree/web && npm run build --workspace @transport-tree/web
FROM nginx:1.27-alpine
COPY --from=build /app/apps/web/dist /usr/share/nginx/html
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
