#!/usr/bin/env python3
"""Create/load only the local SynthDub pairing token in the project .env."""
from __future__ import annotations

import os
import secrets
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENV_FILE = ROOT / ".env"
TOKEN_NAME = "SYNTHDUB_LOCAL_TOKEN"


def valid(value: str) -> bool:
    return len(value) >= 32 and not any(char.isspace() for char in value)


def main() -> int:
    lines = ENV_FILE.read_text(encoding="utf-8").splitlines() if ENV_FILE.exists() else []
    seeded = os.environ.get(TOKEN_NAME, "").strip()
    current = ""
    for line in lines:
        if line.startswith(TOKEN_NAME + "="):
            current = line.split("=", 1)[1].strip().strip("\"'")
            break

    token = seeded if valid(seeded) else current
    if not valid(token):
        token = secrets.token_urlsafe(32)

    output: list[str] = []
    replaced = False
    for line in lines:
        if line.startswith(TOKEN_NAME + "="):
            if not replaced:
                output.append(f"{TOKEN_NAME}={token}")
                replaced = True
        else:
            output.append(line)
    if not replaced:
        output.append(f"{TOKEN_NAME}={token}")

    ENV_FILE.parent.mkdir(parents=True, exist_ok=True)
    temp_file = ENV_FILE.with_name(ENV_FILE.name + ".tmp")
    fd = os.open(temp_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        stream.write("\n".join(output) + "\n")
    os.chmod(temp_file, 0o600)
    os.replace(temp_file, ENV_FILE)
    print(token)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
