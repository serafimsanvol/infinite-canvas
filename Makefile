.PHONY: run down dev build lint format format-check typecheck check test simulate simulate-stress

run:
	docker compose up --build

down:
	docker compose down

dev:
	npm run dev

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

simulate:
	MODE=mixed npm run simulate

simulate-stress:
	MODE=stress npm run simulate
