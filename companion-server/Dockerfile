# Build stage
FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Runtime stage
FROM node:20-alpine

RUN apk add --no-cache ffmpeg

WORKDIR /app

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY package*.json ./

EXPOSE 3000 8000 8765

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const p=process.env.API_PORT||'3000';const t=process.env.COMPANION_API_TOKEN;require('http').get({host:'127.0.0.1',port:p,path:'/api/health',headers:t?{Authorization:'Bearer '+t}:{}}, (r) => process.exit(r.statusCode === 200 || (!t && r.statusCode === 401) ? 0 : 1)).on('error', () => process.exit(1))"

CMD ["node", "dist/index.js"]
