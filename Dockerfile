FROM node:24-slim

WORKDIR /app

COPY package.json server.mjs ./
COPY src ./src
COPY public ./public

ENV HOST=0.0.0.0
ENV PORT=8080
ENV DATA_DIR=/tmp/openfig-data

RUN mkdir -p /tmp/openfig-data && chown -R node:node /app /tmp/openfig-data
USER node

EXPOSE 8080

CMD ["node", "server.mjs"]
