FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8788 \
    RIM_RENDER_DIR=/var/lib/rim-render/jobs

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/services/render-worker /var/lib/rim-render/jobs \
    && chown -R node:node /app /var/lib/rim-render

WORKDIR /app
COPY --chown=node:node services/render-worker/server.mjs ./services/render-worker/server.mjs
COPY --chown=node:node services/render-worker/distributedQueue.mjs ./services/render-worker/distributedQueue.mjs
COPY --chown=node:node services/render-worker/distributedRenderer.mjs ./services/render-worker/distributedRenderer.mjs
COPY --chown=node:node services/render-worker/supabaseObjectStorage.mjs ./services/render-worker/supabaseObjectStorage.mjs
USER node

EXPOSE 8788 8789
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node --input-type=module -e "for(const p of [8788,8789]){try{const r=await fetch('http://127.0.0.1:'+p+'/healthz');if(r.ok)process.exit(0)}catch{}}process.exit(1)" || exit 1

CMD ["node", "services/render-worker/server.mjs"]
