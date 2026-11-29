FROM node:20-alpine
WORKDIR /app
COPY package.json ./
COPY server.js ./
COPY lib ./lib
COPY public ./public
ENV NODE_ENV=production
# Data (db.json + photos) must live on a persistent volume mounted at /app/data
ENV DATA_DIR=/app/data
VOLUME ["/app/data"]
EXPOSE 8080
CMD ["npm", "start"]
