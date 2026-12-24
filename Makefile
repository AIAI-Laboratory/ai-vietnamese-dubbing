SHELL := /bin/sh
JS_FILES := $(shell find extension tests -type f -name '*.js' -print)

.PHONY: check syntax typecheck test start

check: syntax typecheck test

syntax:
	@echo "== Syntax: JavaScript files and extension manifest =="
	@set -eu; for file in $(JS_FILES); do printf 'Checking %s\n' "$$file"; node --check "$$file"; done
	@sh -n scripts/start-local.sh
	@node -e "JSON.parse(require('node:fs').readFileSync('extension/manifest.json', 'utf8'))"
	@echo "Syntax check: PASS"

typecheck:
	@echo "== Typecheck: TypeScript checkJs for extension =="
	@npx --no-install tsc --project tsconfig.json
	@echo "Typecheck: PASS"

test:
	@echo "== Tests: Node test runner =="
	@node --test tests/*.test.js

start: check
	@echo "== Checks passed; opening browser for extension setup =="
	@./scripts/start-local.sh
