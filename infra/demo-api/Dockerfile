FROM node:22-alpine
WORKDIR /app
COPY server.js .
USER node
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=2s CMD wget -qO- http://localhost:8080/admin/state || exit 1
CMD ["node", "server.js"]
