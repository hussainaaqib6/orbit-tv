FROM node:22-bookworm-slim

# ffmpeg + ffsubsync power the audio-based subtitle alignment (VOD/series).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg python3 python3-pip wget ca-certificates \
  && pip3 install --no-cache-dir --break-system-packages ffsubsync \
  && apt-get purge -y python3-pip && apt-get autoremove -y \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY matrix-proxy.js ./
ENV PORT=8091 DATA_DIR=/data
EXPOSE 8091
VOLUME /data
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8091/health || exit 1
CMD ["node", "matrix-proxy.js"]
