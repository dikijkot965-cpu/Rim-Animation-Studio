FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8788 \
    RIM_RENDER_DIR=/var/lib/rim-render/jobs

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app/services/render-worker /app/services/mcp-server /app/src/core /app/src/animation /app/src/audio /var/lib/rim-render/jobs \
    && chown -R node:node /app /var/lib/rim-render

WORKDIR /app
COPY --chown=node:node services/render-worker/server.mjs ./services/render-worker/server.mjs
COPY --chown=node:node services/render-worker/distributedQueue.mjs ./services/render-worker/distributedQueue.mjs
COPY --chown=node:node services/render-worker/distributedRenderer.mjs ./services/render-worker/distributedRenderer.mjs
COPY --chown=node:node services/render-worker/supabaseObjectStorage.mjs ./services/render-worker/supabaseObjectStorage.mjs
COPY --chown=node:node services/mcp-server/headlessRenderer.mjs ./services/mcp-server/headlessRenderer.mjs
COPY --chown=node:node services/mcp-server/headlessCharacterRenderer.mjs ./services/mcp-server/headlessCharacterRenderer.mjs
COPY --chown=node:node src/core/projectSchema.mjs ./src/core/projectSchema.mjs
COPY --chown=node:node src/animation/constraints.mjs ./src/animation/constraints.mjs
COPY --chown=node:node src/animation/faceAnimation.mjs ./src/animation/faceAnimation.mjs
COPY --chown=node:node src/animation/rigReadback.mjs ./src/animation/rigReadback.mjs
COPY --chown=node:node src/core/rasterCel.mjs ./src/core/rasterCel.mjs
COPY --chown=node:node src/core/pngDecoder.mjs ./src/core/pngDecoder.mjs
COPY --chown=node:node src/audio/audioExportNode.mjs ./src/audio/audioExportNode.mjs
COPY --chown=node:node src/audio/audioDspNode.mjs ./src/audio/audioDspNode.mjs
COPY --chown=node:node src/audio/audioEffects.mjs ./src/audio/audioEffects.mjs
USER node

EXPOSE 8788 8789
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node --input-type=module -e "for(const p of [8788,8789]){try{const r=await fetch('http://127.0.0.1:'+p+'/healthz');if(r.ok)process.exit(0)}catch{}}process.exit(1)" || exit 1

CMD ["node", "services/render-worker/server.mjs"]
