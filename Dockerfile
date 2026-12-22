FROM node:22-alpine
RUN apk add --no-cache openssl
# package-lock.json is written by npm 11. The npm 10 bundled with Node 22 refuses it in `npm ci`
# ("Missing: @typescript-eslint/utils@8.x from lock file"), so build with the same npm as the laptops.
RUN npm install -g npm@11.21.3

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json* ./

RUN npm ci --omit=dev && npm cache clean --force

COPY . .

RUN npm run build

CMD ["npm", "run", "docker-start"]
