# AGENTS.md — strava-to-gcal

Guidelines for coding agents working in `gtracy/strava-to-gcal`.

## Stack & Runtime
- **Runtime:** Node.js **24** (root backend + `frontend/` + `infrastructure/`)
- **Backend & Infra:** AWS Lambda, DynamoDB, SQS, KMS, SES via **AWS CDK** (`us-east-2`)
- **Frontend:** React + Vite (`frontend/`)
- **Tests:** Jest (root & `infrastructure/`), Vitest + Playwright (`frontend/`)

## Setup & Verification Commands
```bash
npm ci && npm ci --prefix frontend && npm ci --prefix infrastructure
npm test                              # Backend unit tests (Jest)
npm test --prefix frontend            # Frontend unit tests (Vitest)
npm test --prefix infrastructure      # CDK tests (Jest)
npm run build:frontend                # Build frontend production bundle
# For E2E: (cd frontend && npx playwright install chromium && npm run test:e2e)
```

## Deploy & Branch Rules
- **Deploys:** Triggered on a published **GitHub Release** (`release: types: [published]`) to AWS (`us-east-2`) via CDK.
- **Branch discipline:** Always work on a feature branch and open a PR against `main`.

## Security & Code Conventions
- Set `Content-Type: application/json; charset=utf-8` and `X-Content-Type-Options: nosniff` on JSON HTTP responses; never reflect raw user input without proper headers/escaping.
- Use `pino` for structured logging; never log OAuth tokens, refresh tokens, or PII.
- Never commit `.env` files, Google/Strava secrets, or AWS credentials.
- Always link PRs to the corresponding GitHub issue (`Closes #<n>`).
