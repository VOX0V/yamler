FROM node:22-alpine AS build
WORKDIR /app
COPY filer/package.json ./
RUN npm install
COPY filer/tsconfig.json ./
COPY filer/src ./src
COPY filer/public ./public
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production FILER_CONFIG_DIR=/config
COPY filer/package.json filer/settings.default.yml ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
EXPOSE 8080
CMD ["node", "dist/server.js"]
