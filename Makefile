SHELL := /bin/sh
JS_FILES := $(shell find extension tests -type f -name '*.js' -print)

.PHONY: check syntax typecheck test start up

check: syntax typecheck test

syntax:
	@echo "== Syntax: JavaScript files and extension manifest =="
	@set -eu; for file in $(JS_FILES); do printf 'Checking %s\n' "$$file"; node --check "$$file"; done
	@for file in scripts/start-local.sh scripts/start-compose.sh local-runtime/run.sh; do bash -n "$$file"; done
	@sh -n local-runtime/docker-entrypoint.sh
	@python3 -c "import ast, pathlib; ast.parse(pathlib.Path('scripts/ensure-pairing-token.py').read_text())"
	@node -e "JSON.parse(require('node:fs').readFileSync('extension/manifest.json', 'utf8'))"
	@python3 -c "import ast, pathlib; ast.parse(pathlib.Path('local-runtime/server.py').read_text())"
	@echo "Syntax check: PASS"

typecheck:
	@echo "== Typecheck: TypeScript checkJs for extension =="
	@npx --no-install tsc --project tsconfig.json
	@echo "Typecheck: PASS"

test:
	@echo "== Tests: Node test runner =="
	@node --test tests/*.test.js
	@python3 local-runtime/tests/test_server.py

start: check
	@echo "== Checks passed; opening browser for extension setup =="
	@./scripts/start-local.sh

up:
	@./scripts/start-compose.sh
