FROM node:22-slim

WORKDIR /app

# Copy dependency manifests
COPY package.json package-lock.json ./

# Install all dependencies (including devDependencies required for build & tsx runner)
RUN npm ci

# Copy application source code
COPY . .

# Build frontend assets with Vite
RUN npm run build

# Create directory for persistent SQLite database volume
RUN mkdir -p /data

# Default environment configuration
ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_URL=file:/data/myny.db
ENV LIVE_MANUS_URL=https://meyoufitness-gvnumdpq.manus.space
ENV REQUIRE_AUTH=true

EXPOSE 3000

CMD ["./node_modules/.bin/tsx", "src/server/prodServer.ts"]
