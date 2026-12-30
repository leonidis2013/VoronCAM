# VoronCAM: self-hosted print monitor for Klipper
FROM node:22-alpine
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
# ffmpeg records and makes timelapses; tini passes on the stop signal so recordings are closed properly
RUN apk add --no-cache ffmpeg tini tzdata
WORKDIR /app
COPY package.json VERSION server.js ./
COPY lib ./lib
COPY public ./public
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
