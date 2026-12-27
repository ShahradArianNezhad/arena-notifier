# syntax=docker/dockerfile:1
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public
COPY triggers ./triggers
ENV PORT=8787 HOST=0.0.0.0 AGENTPING_DATA=/data
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server.js"]
