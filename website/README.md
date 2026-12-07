# Polytech AI — website (Astro + HTMX frontend, NestJS + PostgreSQL backend)

Lightweight student-facing website for **Polytech AI**:

- **Frontend** — [Astro](https://astro.build) (SSR, Node adapter) + [HTMX](https://htmx.org): server-rendered pages, HTML-fragment chat, no React/Vue, minimal JS. Pages: landing `/`, `/login`, `/chat`, `/privacy`.
- **Backend** — [NestJS](https://nestjs.com) + [TypeORM](https://typeorm.io) + **PostgreSQL**: auth, agentic chat (tool-use loop over an OpenAI-compatible LLM), RAG over the LPNU knowledge base (JSON index built by `python3 -m rag.polytech_rag ingest` from the repo root).
- **Agentic capabilities** — the assistant runs a tool loop (`kb_search`, `official_links`, `current_datetime`) against the RAG index before answering; tool traces are returned with each answer.
- **Access** — only `@lpnu.ua` accounts: OIDC ID-token verification (RS256, JWKS) in production; email+domain dev login only on localhost (`AUTH_DEV_MODE=true`).
- **Privacy by design** — conversations are NOT stored by default (`retention=0`); persistence requires explicit opt-in (`saveHistory`); audit log is aggregate-only (route/status/latency); `DELETE /auth/me` = full GDPR erasure; sessions stored as SHA-256 hashes only.

## Run locally

```bash
# 0. From repo root: build the RAG index once
python3 -m rag.polytech_rag ingest

# 1. Postgres (local) — or: docker compose up postgres
createdb polytech_ai   # or your preferred way

# 2. Backend
cd website/backend
cp ../.env.example .env   # adjust DB_* / LLM_*
npm install
npm run build
AUTH_DEV_MODE=true LLM_MOCK=1 DB_HOST=127.0.0.1 DB_USER=$USER DB_NAME=polytech_ai npm start
# -> http://localhost:3000/health

# 3. Frontend
cd ../frontend
npm install
BACKEND_URL=http://localhost:3000 npm run dev
# -> http://localhost:4321
```

Smoke test (backend up, `LLM_MOCK=1`):

```bash
cd website/backend && node test/smoke.mjs
```

## Run with Docker

```bash
cd website
# build RAG index at repo root first (see above)
docker compose up --build
# frontend: http://localhost:4321   backend: http://localhost:3000
```

## API

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/health` | no | liveness + RAG stats |
| GET | `/sources` | no | official KB source URLs |
| GET | `/privacy` | no | this deployment's privacy posture |
| POST | `/auth/login` | no | `{email}` (dev) or `{idToken}` (OIDC) → `{sessionToken}`; @lpnu.ua only |
| POST | `/auth/logout` | yes | revoke session |
| DELETE | `/auth/me` | yes | GDPR Art. 17 erasure |
| POST | `/chat` | yes | `{message, history?, lang?}` → `{answer, sources, toolCalls, lang}` |
| GET | `/chat/history` | yes | saved conversations (only if user opted in) |
| POST | `/chat/settings` | yes | `{saveHistory: boolean}` — consent switch |

Frontend proxies: `POST /api/login`, `POST /api/logout`, `POST /api/chat` (HTMX, returns HTML fragment; session in httpOnly cookie).

## Layout

```
website/
  docker-compose.yml     postgres + backend + frontend
  .env.example
  backend/               NestJS + TypeORM (src: auth, chat, agent, rag, health, common)
    test/smoke.mjs       e2e smoke (auth allow/deny, chat, RAG sources, GDPR delete)
  frontend/              Astro + HTMX (src: pages, pages/api, layouts, components, styles)
```

Env vars: see `.env.example`. The RAG index path (`POLYTECH_INDEX_PATH`) and prompts dir (`POLYTECH_PROMPTS_DIR`) point at the repo-root artifacts by default.

## Security & E2E encryption (post-review hardening)

A Sunfire security review (40/40 changed files, 13 findings) was run and **all findings fixed**:

- **E2E encryption of prompts** — the browser encrypts every prompt with AES-256-GCM, key = `HKDF-SHA256(sessionToken, "polytech-ai/e2e/v1")` (`frontend/src/lib/crypto.ts`); only ciphertext crosses the wire (`{enc:{iv,tag,ct}}`); the backend decrypts **in memory only** to run the agent and re-encrypts the answer (`backend/src/common/e2e.ts`). Plaintext is never logged and never persisted; consented history is stored as ciphertext. `E2E_ENFORCE=true` rejects plaintext `/chat`. Verified: encrypted round-trip, tampered ciphertext → 400, wrong session key → undecryptable (`backend/test/e2e-enc.mjs`, 8/8). Honest boundary: the LLM provider sees plaintext during inference — with Cloudflare Workers AI (see `cloudflare/`) it never leaves Cloudflare.
- Token-leak fix (session token was rendered into HTML), `Secure` cookie on https, security headers everywhere (CSP, `frame-ancestors 'none'`, nosniff, HSTS, Referrer-Policy), rate limits on `/auth/login` + `/chat`, OIDC `aud` check + cached JWKS, dev login loopback-only, audit log now records errors too, TypeORM `synchronize` off in production, Postgres not exposed (loopback-only port, no default password), exact-host `allowedDomains`.

## Cloudflare

`cloudflare/STRATEGY.md` — dev/deploy strategy (wrangler, miniflare local, preview per PR, Neon+Hyperdrive Postgres, Cloudflare Access for @lpnu.ua, Workers AI for the LLM, R2 for the KB index, KV for rate limits). `cloudflare/worker/` — deployable Hono Worker; test-deployed with `wrangler dev --local` (all checks green) and `wrangler deploy --dry-run`.
