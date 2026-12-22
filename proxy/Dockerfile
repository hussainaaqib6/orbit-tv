FROM node:22-alpine
RUN apk add --no-cache tzdata wget
WORKDIR /app
COPY matrix-proxy.js ./
ENV PORT=8091 DATA_DIR=/data
EXPOSE 8091
VOLUME /data
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8091/health || exit 1
USER node
CMD ["node", "matrix-proxy.js"]
