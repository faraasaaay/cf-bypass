FROM oven/bun:1

RUN apt-get update && apt-get install -y --fix-missing \
    wget \
    gnupg \
    ca-certificates \
    apt-transport-https \
    chromium \
    chromium-driver \
    xvfb \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_BIN=/usr/bin/chromium
# One solve = one Chromium renderer (~80-150 MB). 4 fits a 1 GB container with
# the shared browser + Xvfb; raise only with RAM.
ENV BROWSER_LIMIT=4
ENV MAX_QUEUE=8
ENV TIMEOUT=30000
ENV PAGE_POOL_SIZE=1
ENV MAX_RSS_MB=0
ENV CACHE_TTL_MS=1800000
ENV CACHE_MAX_ENTRIES=500
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY . .

EXPOSE 8742

CMD ["bun", "start"]
