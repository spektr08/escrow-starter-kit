FROM node:22-alpine
WORKDIR /app
RUN mkdir /app/data && chown node:node /app/data
COPY package.json server.mjs escrow.mjs ./
COPY public/ public/
USER node
EXPOSE 3030
CMD ["node", "server.mjs"]
