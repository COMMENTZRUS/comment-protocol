FROM node:22.14-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN node -e "import('node:sqlite').then(m => { if (!m.DatabaseSync) process.exit(1); })" \
  && mkdir -p /data && chown -R node:node /app /data
ENV PORT=8787
ENV DATA_DIR=/data
EXPOSE 8787
VOLUME ["/data"]
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "src/index.mjs"]
