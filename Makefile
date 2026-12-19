# The integration check in a container (compose.yaml). See gorch/USAGE.md -> Running it in Docker.
# Arguments for the check go in ARGS: `make integration ARGS="--keep --timeout 60"`.

COMPOSE ?= docker compose
SERVICE := integration
ARGS ?=
# Created by you before Docker would create them as root (rootful Docker, non-root login).
HOST_DIRS := docker/integration/secrets .local/integration-check

.DEFAULT_GOAL := help
.PHONY: help integration-build integration-gh-login integration-prereqs integration integration-shell integration-smoke

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{ printf "  %-22s %s\n", $$1, $$2 }'

$(HOST_DIRS):
	mkdir -p $@

integration-build: ## Build the integration-check image
	$(COMPOSE) build $(SERVICE)

integration-gh-login: | $(HOST_DIRS) ## Log gh in as yourself (never the bot), kept in the gh-config volume
	$(COMPOSE) run --rm $(SERVICE) gh auth login

integration-prereqs: | $(HOST_DIRS) ## Run the doctor only; creates nothing
	$(COMPOSE) run --rm $(SERVICE) --prereqs-only $(ARGS)

integration: | $(HOST_DIRS) ## Run the full check with the Inbox at http://127.0.0.1:19400/ (ARGS go to the check)
	$(COMPOSE) run --rm --service-ports $(SERVICE) $(ARGS)

integration-shell: | $(HOST_DIRS) ## Open bash in the container after the same startup
	$(COMPOSE) run --rm $(SERVICE) bash

integration-smoke: ## Smoke-test the image: no credentials, no model credits
	bash docker/integration/smoke-test.sh
