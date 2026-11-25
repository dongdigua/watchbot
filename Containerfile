FROM node:26-trixie-slim
ENV NODE_ENV=production
WORKDIR /app
RUN npm install --global pnpm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
COPY src ./src
RUN mkdir data && chown node:node data
USER node
CMD ["node", "src/main.ts"]
