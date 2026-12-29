FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8789 \
    HOST=0.0.0.0 \
    RIM_MCP_TRANSPORT=http \
    RIM_PROJECT_DIR=/var/lib/rim-mcp/projects

RUN mkdir -p /app/services/mcp-server /app/services/render-worker /app/src/core /app/src/animation /app/src/production /app/src/quality /app/src/audio /var/lib/rim-mcp/projects \
    && chown -R node:node /app /var/lib/rim-mcp

WORKDIR /app
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY --chown=node:node src/core/projectSchema.mjs ./src/core/projectSchema.mjs
COPY --chown=node:node src/core/rasterCel.mjs ./src/core/rasterCel.mjs
COPY --chown=node:node src/core/pngDecoder.mjs ./src/core/pngDecoder.mjs
COPY --chown=node:node src/core/assetPipeline.mjs ./src/core/assetPipeline.mjs
COPY --chown=node:node src/core/mcpRegistryVersion.mjs ./src/core/mcpRegistryVersion.mjs
COPY --chown=node:node src/animation/motionLibrary.mjs ./src/animation/motionLibrary.mjs
COPY --chown=node:node src/animation/sceneDiff.mjs ./src/animation/sceneDiff.mjs
COPY --chown=node:node src/animation/rigReadback.mjs ./src/animation/rigReadback.mjs
COPY --chown=node:node src/animation/characterPresets.mjs ./src/animation/characterPresets.mjs
COPY --chown=node:node src/animation/poseLibrary.mjs ./src/animation/poseLibrary.mjs
COPY --chown=node:node src/animation/constraints.mjs ./src/animation/constraints.mjs
COPY --chown=node:node src/animation/faceAnimation.mjs ./src/animation/faceAnimation.mjs
COPY --chown=node:node src/animation/sceneComposition.mjs ./src/animation/sceneComposition.mjs
COPY --chown=node:node src/production/directorPlanner.mjs ./src/production/directorPlanner.mjs
COPY --chown=node:node src/quality/continuityAnalyzer.mjs ./src/quality/continuityAnalyzer.mjs
COPY --chown=node:node src/quality/sceneReviewPack.mjs ./src/quality/sceneReviewPack.mjs
COPY --chown=node:node src/quality/rigStability.mjs ./src/quality/rigStability.mjs
COPY --chown=node:node src/quality/animationGraph.mjs ./src/quality/animationGraph.mjs
COPY --chown=node:node src/audio/audioDucking.mjs ./src/audio/audioDucking.mjs
COPY --chown=node:node src/audio/audioEffects.mjs ./src/audio/audioEffects.mjs
COPY --chown=node:node src/audio/pcmWav.mjs ./src/audio/pcmWav.mjs
COPY --chown=node:node src/audio/audioDspNode.mjs ./src/audio/audioDspNode.mjs
COPY --chown=node:node src/audio/audioExportNode.mjs ./src/audio/audioExportNode.mjs
COPY --chown=node:node services/mcp-server/server.mjs ./services/mcp-server/server.mjs
COPY --chown=node:node services/mcp-server/audioTools.mjs ./services/mcp-server/audioTools.mjs
COPY --chown=node:node services/mcp-server/rigReadback.mjs ./services/mcp-server/rigReadback.mjs
COPY --chown=node:node services/mcp-server/headlessRenderer.mjs ./services/mcp-server/headlessRenderer.mjs
COPY --chown=node:node services/mcp-server/headlessCharacterRenderer.mjs ./services/mcp-server/headlessCharacterRenderer.mjs

COPY --chown=node:node services/mcp-server/taskOrchestrator.mjs ./services/mcp-server/taskOrchestrator.mjs
COPY --chown=node:node services/render-worker/distributedQueue.mjs ./services/render-worker/distributedQueue.mjs
USER node
EXPOSE 8789
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node --input-type=module -e "const r=await fetch('http://127.0.0.1:8789/healthz');if(!r.ok)process.exit(1)" || exit 1

CMD ["node", "services/mcp-server/server.mjs"]
