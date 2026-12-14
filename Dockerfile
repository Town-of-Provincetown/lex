FROM node:22-bookworm-slim AS builder

RUN apt-get update && apt-get install -y --no-install-recommends \
    git \
    ca-certificates \
    poppler-utils \
    tesseract-ocr \
    python3 \
    python3-pip \
    python3-venv \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --no-cache-dir PyMuPDF==1.26.6 Pillow==12.1.1

WORKDIR /src
COPY . .

RUN cd prototype && /opt/venv/bin/python src/import.py && /opt/venv/bin/python src/build.py

FROM node:22-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    gnupg \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends postgresql-client-18 poppler-utils python3 git \
  && apt-get purge -y --auto-remove curl gnupg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server ./server
COPY scripts ./scripts
COPY jurisdictions/provincetown ./jurisdictions/provincetown
COPY prototype/src ./prototype/src
RUN chmod +x ./scripts/*.sh && mkdir -p /data/backups
COPY --from=builder /src/prototype/index.html ./prototype/index.html
COPY --from=builder /src/prototype/Lex.html ./prototype/Lex.html
COPY --from=builder /src/prototype/figures ./prototype/figures
COPY --from=builder /src/prototype/src/pages.json ./prototype/src/pages.json
COPY --from=builder /src/prototype/src/images.json ./prototype/src/images.json
COPY --from=builder /src/prototype/src/SHA256SUMS ./prototype/src/SHA256SUMS

ENV NODE_ENV=production
ENV PORT=3000
ENV LEX_AUTO_MIGRATE=0

EXPOSE 3000

CMD ["sh", "-c", "node server/db/migrate.js && node server/seed/seed.js && exec node server/index.js"]
