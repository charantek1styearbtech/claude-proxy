FROM node:22-alpine
WORKDIR /app
COPY package.json server.mjs ./
# NOTE: no PORT here — Railway/Render inject PORT at runtime and it must win.
# server.mjs defaults to 8787 when PORT is unset (local Docker / Compose).
ENV NODE_ENV=production HOST=0.0.0.0
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1:$${PORT:-8787}/health || exit 1
CMD ["node", "server.mjs"]
