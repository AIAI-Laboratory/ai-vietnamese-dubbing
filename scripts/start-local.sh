#!/usr/bin/env sh
set -eu

browser=${BROWSER:-google-chrome-stable}
profile=${CHROME_PROFILE:-${XDG_DATA_HOME:-"$HOME/.local/share"}/ai-vietnamese-dubbing/chrome-profile}
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
extension="$root/extension"

if ! command -v "$browser" >/dev/null 2>&1; then
  printf 'ERROR: Chrome/Chromium executable not found: %s\n' "$browser" >&2
  printf 'Set BROWSER=/path/to/chrome and retry.\n' >&2
  exit 1
fi
if [ ! -f "$extension/manifest.json" ]; then
  printf 'ERROR: extension manifest not found: %s/manifest.json\n' "$extension" >&2
  exit 1
fi

mkdir -p "$profile"
printf 'Extension directory: %s\n' "$extension"
printf 'Chrome profile: %s\n' "$profile"
printf '\nAPI preflight is interactive: API keys live in Chrome storage, not in .env.\n'

browser_version=$("$browser" --version 2>/dev/null || true)
major_version=$(printf '%s\n' "$browser_version" | sed -nE 's/.*Google Chrome ([0-9]+).*/\1/p')
if [ -n "$major_version" ] && [ "$major_version" -ge 137 ]; then
  printf '\n%s removed --load-extension. In chrome://extensions, enable Developer mode, click Load unpacked, and select:\n  %s\n' "$browser_version" "$extension"
  printf 'Then open the extension Options and test the shared LLM and TTS APIs.\n\n'
  exec "$browser" --user-data-dir="$profile" --new-window chrome://extensions
fi

printf '\nLaunching browser with the unpacked extension.\n'
printf 'After it loads, open Options and test the shared LLM and TTS APIs.\n\n'
exec "$browser" \
  --user-data-dir="$profile" \
  --load-extension="$extension" \
  --new-window \
  chrome://extensions
