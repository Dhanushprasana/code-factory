 FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      build-essential \
      ca-certificates \
      cmake \
      coreutils \
      curl \
      git \
      meson \
      ninja-build \
      pkg-config \
      python3 \
      python3-pip \
      python3-pytest \
      python3-venv \
      golang-go \
      cargo \
      rustc \
      maven \
      gradle \
      make \
      less \
      ripgrep \
    && rm -rf /var/lib/apt/lists/*

RUN arch="$(dpkg --print-architecture)" \
    && case "$arch" in amd64) nub_arch="x64";; arm64) nub_arch="arm64";; *) echo "Unsupported arch: $arch" >&2; exit 1;; esac \
    && mkdir -p /opt/nub \
    && curl -fsSL "https://github.com/nubjs/nub/releases/download/v0.8.3/nub-linux-${nub_arch}.tar.gz" -o /tmp/nub.tar.gz \
    && tar -xzf /tmp/nub.tar.gz -C /opt/nub \
    && rm -f /tmp/nub.tar.gz \
    && chmod +x /opt/nub/bin/nub \
    && ln -sf /opt/nub/bin/nub /usr/local/bin/nub

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV COREPACK_HOME=/home/node/.cache/corepack
COPY apps/validation-runner/requirements.txt /tmp/runner-requirements.txt
RUN corepack enable \
    && corepack prepare pnpm@9.15.0 --activate \
    && corepack prepare yarn@1.22.22 --activate \
    && npx --yes playwright install --with-deps chromium || true \
    && chown -R node:node /home/node \
    && python3 -m venv /opt/runner-venv --system-site-packages \
    && /opt/runner-venv/bin/pip install --no-cache-dir -r /tmp/runner-requirements.txt

WORKDIR /workspace
RUN chown node:node /workspace
WORKDIR /runner
COPY apps/validation-runner/app.py ./app.py
COPY apps/validation-runner/test_app.py ./test_app.py
ENV PATH="/opt/runner-venv/bin:${PATH}"
EXPOSE 8010
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8010"]
