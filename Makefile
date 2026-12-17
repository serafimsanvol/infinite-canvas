STRESS_TARGETS := stress-writes stress-reads stress-sse stress-cooldown stress-combined stress-chunks
SCALE_SIM_TARGETS := simulate-10k simulate-25k simulate-50k

.PHONY: run down run-scale down-scale dev-server dev-web build lint format format-check typecheck check test test-unit test-integration test-e2e simulate simulate-stress $(STRESS_TARGETS) $(SCALE_SIM_TARGETS)

COMPOSE_LOCAL := docker compose -f docker-compose.yml -f docker-compose.local.yml
COMPOSE_SCALE_FILES := -f docker-compose.yml $(if $(filter 1 true,$(NO_OTEL)),,-f docker-compose.local.yml) -f docker-compose.scale.yml
COMPOSE_SCALE := docker compose $(COMPOSE_SCALE_FILES)

run:
	$(COMPOSE_LOCAL) up --build

down:
	$(COMPOSE_LOCAL) down

run-scale:
	$(COMPOSE_SCALE) up --build

down-scale:
	docker compose -f docker-compose.yml -f docker-compose.local.yml -f docker-compose.scale.yml down

dev-server:
	npm run dev:server

dev-web:
	npm run dev:web

build:
	npm run build

lint:
	npm run lint

format:
	npm run format

format-check:
	npm run format:check

typecheck:
	npm run typecheck

check:
	npm run check

test:
	npm test

test-unit:
	npm run test:unit

test-integration:
	npm run test:integration

test-e2e:
	npm run test:e2e

TARGET_URL ?= http://localhost:8080

simulate:
	TARGET_URL=$(TARGET_URL) MODE=mixed npm run simulate

simulate-stress:
	TARGET_URL=$(TARGET_URL) MODE=stress npm run simulate

$(STRESS_TARGETS): stress-%:
	TARGET_URL=$(TARGET_URL) MODE=$* npm run simulate

simulate-10k:
	TARGET_URL=$(TARGET_URL) MODE=scale VIEWERS=10000 npm run simulate

simulate-25k:
	TARGET_URL=$(TARGET_URL) MODE=scale VIEWERS=25000 npm run simulate

simulate-50k:
	TARGET_URL=$(TARGET_URL) MODE=scale VIEWERS=50000 npm run simulate
