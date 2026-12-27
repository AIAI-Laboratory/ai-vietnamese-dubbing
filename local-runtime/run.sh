#!/usr/bin/env bash
set -Eeuo pipefail

PROJECT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="$PROJECT_DIR/local-runtime"
LOG_DIR="$RUNTIME_DIR/logs"
EXTENSION_ID="${SYNTHDUB_EXTENSION_ID:-}"

fail() { printf '\nSynthDub server: %s\n' "$*" >&2; exit 1; }

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  cat <<'HELP'
Usage: ./local-runtime/run.sh

LLM Base URL, model ID, and API key are configured from SynthDub Options in the
browser. The API key stays in Chrome storage and is sent only to the loopback
gateway at request time. KorvaTTS (44.1 kHz ONNX) is the built-in local TTS.

Only the pairing token is stored in the project-root .env (mode 0600); LLM
provider settings stay in the extension. Optional environment overrides include
SYNTHDUB_EXTENSION_ID, SYNTHDUB_LOCAL_TOKEN, SYNTHDUB_PORT, SYNTHDUB_KORVA_STEPS,
SYNTHDUB_TTS_THREADS, and SYNTHDUB_LOG_LEVEL.
HELP
  exit 0
fi

command -v python3 >/dev/null 2>&1 || fail "Python 3.11+ is required."
python3 -c 'import sys; assert sys.version_info >= (3, 11)' || fail "Python 3.11+ is required."
mkdir -p "$LOG_DIR"

if [[ -z "$EXTENSION_ID" ]]; then
  EXTENSION_ID="$(python3 - "$PROJECT_DIR/extension" <<'PY'
import glob, json, pathlib, sys
wanted = pathlib.Path(sys.argv[1]).resolve()
for pattern in (str(pathlib.Path.home()/".config/google-chrome/*/Preferences"),
                str(pathlib.Path.home()/".config/chromium/*/Preferences")):
    for filename in glob.glob(pattern):
        try:
            entries = json.loads(pathlib.Path(filename).read_text()).get("extensions", {}).get("settings", {})
            for extension_id, item in entries.items():
                if item.get("path") and pathlib.Path(item["path"]).resolve() == wanted:
                    print(extension_id); raise SystemExit(0)
        except (OSError, ValueError):
            pass
PY
)"
fi
[[ -z "$EXTENSION_ID" || "$EXTENSION_ID" =~ ^[a-p]{32}$ ]] || fail "SYNTHDUB_EXTENSION_ID must be the 32-character ID shown by chrome://extensions."

command -v uv >/dev/null 2>&1 || fail "Install uv first: https://docs.astral.sh/uv/getting-started/installation/"
uv sync --project "$RUNTIME_DIR" || fail "Could not install KorvaTTS dependencies."
LOCAL_TOKEN="$(python3 "$PROJECT_DIR/scripts/ensure-pairing-token.py")" \
  || fail "Could not create or load pairing token in .env."
export SYNTHDUB_LOCAL_TOKEN="$LOCAL_TOKEN"
export SYNTHDUB_KORVA_STEPS="${SYNTHDUB_KORVA_STEPS:-12}"
printf 'Pairing token for extension (copy this once): %s\n' "$LOCAL_TOKEN"
ARGS=(--port "${SYNTHDUB_PORT:-18765}")
if [[ -n "$EXTENSION_ID" ]]; then ARGS+=(--extension-id "$EXTENSION_ID"); fi
printf 'SynthDub server starting (KorvaTTS 44.1 kHz ONNX; configure LLM in extension Options)...\n'
exec uv run --project "$RUNTIME_DIR" python "$RUNTIME_DIR/server.py" "${ARGS[@]}"
