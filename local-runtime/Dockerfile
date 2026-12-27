FROM ghcr.io/astral-sh/uv:0.12.10 AS uv-bin
FROM python:3.13-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_LINK_MODE=copy \
    HF_HOME=/cache/huggingface \
    HOME=/cache \
    XDG_CACHE_HOME=/cache/xdg \
    PATH="/opt/venv/bin:${PATH}"

COPY --from=uv-bin /uv /uvx /bin/

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libgomp1 \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project

COPY server.py ./server.py
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh \
    && groupadd --system --gid 10001 synthdub \
    && useradd --system --uid 10001 --gid synthdub --home-dir /home/synthdub --create-home --shell /usr/sbin/nologin synthdub \
    && mkdir -p /data /logs /cache/huggingface \
    && chown -R synthdub:synthdub /data /logs /cache /home/synthdub

USER 10001:10001
EXPOSE 8765
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["--port", "8765", "--bind-host", "0.0.0.0", "--endpoint-config-file", "/data/endpoints.json", "--log-file", "/logs/runtime.log"]
