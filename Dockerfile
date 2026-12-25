FROM node:24-alpine AS assets
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY scripts ./scripts
COPY public ./public
RUN npm run vendor

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.js relay.js ./
COPY --from=assets /app/public ./public
USER node
EXPOSE 3000/tcp 3000/udp
CMD ["node", "server.js"]
