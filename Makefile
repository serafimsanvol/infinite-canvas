.PHONY: run down dev-server dev-web build lint format format-check typecheck check test test-unit test-integration test-e2e simulate simulate-stress stress-writes stress-reads stress-sse stress-cooldown stress-combined stress-chunks

COMPOSE_LOCAL := docker compose -f docker-compose.yml -f docker-compose.local.yml

run:
	$(COMPOSE_LOCAL) up --build

down:
	$(COMPOSE_LOCAL) down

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

stress-writes:
	TARGET_URL=$(TARGET_URL) MODE=writes npm run simulate

stress-reads:
	TARGET_URL=$(TARGET_URL) MODE=reads npm run simulate

stress-sse:
	TARGET_URL=$(TARGET_URL) MODE=sse npm run simulate

stress-cooldown:
	TARGET_URL=$(TARGET_URL) MODE=cooldown npm run simulate

stress-combined:
	TARGET_URL=$(TARGET_URL) MODE=combined npm run simulate

stress-chunks:
	TARGET_URL=$(TARGET_URL) MODE=chunks npm run simulate
