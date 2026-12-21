FROM node:22-alpine
WORKDIR /app
COPY server.js ./
COPY public ./public
ENV PORT=80 DATA_DIR=/data NODE_ENV=production
RUN mkdir -p /data
VOLUME ["/data"]
EXPOSE 80
CMD ["node", "server.js"]
