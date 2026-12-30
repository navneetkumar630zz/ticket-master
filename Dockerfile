# One image for every Node service; docker-compose picks the entry point.
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY services/gateway/package.json services/gateway/
COPY services/user/package.json services/user/
COPY services/event/package.json services/event/
COPY services/search/package.json services/search/
COPY services/booking/package.json services/booking/
COPY services/queue/package.json services/queue/
COPY services/indexer/package.json services/indexer/
COPY dev/fake-stripe/package.json dev/fake-stripe/
RUN npm ci --omit=dev --no-audit --no-fund
COPY . .
USER node
