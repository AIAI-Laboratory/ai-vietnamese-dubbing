#!/bin/sh
set -eu

DATA_DIR="${SYNTHDUB_DATA_DIR:-/data}"
TOKEN_FILE="$DATA_DIR/pairing-token"

token_length=0
if [ -n "${SYNTHDUB_LOCAL_TOKEN:-}" ]; then
    token_length=${#SYNTHDUB_LOCAL_TOKEN}
fi
if [ "$token_length" -lt 32 ]; then
    SYNTHDUB_LOCAL_TOKEN=""
fi
if [ -z "${SYNTHDUB_LOCAL_TOKEN:-}" ] && [ -s "$TOKEN_FILE" ]; then
    candidate="$(cat "$TOKEN_FILE")"
    if [ "${#candidate}" -ge 32 ] && ! printf '%s' "$candidate" | grep -q '[[:space:]]'; then
        SYNTHDUB_LOCAL_TOKEN="$candidate"
    fi
fi
if [ -z "${SYNTHDUB_LOCAL_TOKEN:-}" ]; then
    SYNTHDUB_LOCAL_TOKEN="$(python -c 'import secrets; print(secrets.token_urlsafe(32))')"
fi
if [ ! -s "$TOKEN_FILE" ] || [ "$(cat "$TOKEN_FILE")" != "$SYNTHDUB_LOCAL_TOKEN" ]; then
    temp_file="$TOKEN_FILE.tmp"
    (umask 077 && printf '%s\n' "$SYNTHDUB_LOCAL_TOKEN" > "$temp_file")
    mv "$temp_file" "$TOKEN_FILE"
    chmod 600 "$TOKEN_FILE"
fi
export SYNTHDUB_LOCAL_TOKEN

exec python /app/server.py "$@"
