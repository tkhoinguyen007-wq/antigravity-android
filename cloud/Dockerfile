# syntax=docker/dockerfile:1
# Antigravity Cloud Gateway + Linux ARM64 Core (iOS PWA Edition)
# Target architecture: linux/arm64 (Oracle Cloud Ampere A1, Hetzner CAX, AWS Graviton, Apple Silicon, RPi 5)

FROM --platform=linux/arm64 node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    AGY_REPO_DIR=/opt/agy \
    AGY_DATA_DIR=/data \
    AGY_WORKSPACE_DIR=/data/projects \
    PORT=8080 \
    HOST=0.0.0.0

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash \
      build-essential \
      ca-certificates \
      curl \
      git \
      jq \
      openssh-client \
      procps \
      python3 \
      python3-pip \
      python3-venv \
      ripgrep \
      tini \
      xz-utils \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/agy

# Copy only the runtime, web UI, config, and cloud gateway layers
COPY config/ /opt/agy/config/
COPY core/ /opt/agy/core/
COPY web/ /opt/agy/web/
COPY cloud/ /opt/agy/cloud/

# Ensure Unix LF line endings and executable permissions, then build web/generated/**
RUN sed -i 's/\r$//' /opt/agy/web/build.sh /opt/agy/cloud/entrypoint.sh /opt/agy/cloud/open-url-hook.sh \
    && chmod +x /opt/agy/web/build.sh /opt/agy/cloud/entrypoint.sh /opt/agy/cloud/open-url-hook.sh /opt/agy/core/glibc/* \
    && bash /opt/agy/web/build.sh \
    && mkdir -p /data/projects

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/cloud/health >/dev/null || exit 1

ENTRYPOINT ["/usr/bin/tini", "--", "/opt/agy/cloud/entrypoint.sh"]
