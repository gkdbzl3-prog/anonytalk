FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 DB_FILE=/data/anonytalk.sqlite
COPY package.json server.js ./
COPY lib ./lib
COPY public ./public
RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 3000
# Fly.io 볼륨(/data)은 root 소유로 붙는다: 소유자를 맞춘 뒤 권한 없는 node 사용자로 실행
CMD ["sh", "-c", "chown node:node /data && exec su node -s /bin/sh -c 'exec node --disable-warning=ExperimentalWarning server.js'"]
