#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
python3 "$PROJECT_DIR/scripts/ensure-pairing-token.py" >/dev/null
cd "$PROJECT_DIR"
exec docker compose up -d --build "$@"
