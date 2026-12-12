FROM node:22-alpine
WORKDIR /app
COPY package.json ./package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/graph-engine/package.json ./packages/graph-engine/package.json
RUN npm install --omit=dev --workspace @transport-tree/api --workspace @transport-tree/graph-engine
COPY apps/api ./apps/api
COPY packages/graph-engine ./packages/graph-engine
EXPOSE 3001
CMD ["npm", "run", "start", "--workspace", "@transport-tree/api"]
