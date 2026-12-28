FROM node:22-alpine
RUN apk add --no-cache openssl

EXPOSE 3000

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json* ./

RUN npm ci --omit=dev && npm cache clean --force

COPY . .

# Generate the database client and build once, at image build time,
# so a start only applies pending migrations and starts the server.
RUN npx prisma generate && npm run build

# "exec" puts the server in the shell's place, so the host's stop signal
# reaches it and it can finish what is under way (server.mjs).
CMD ["sh", "-c", "npx prisma migrate deploy && exec node server.mjs"]
