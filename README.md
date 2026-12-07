# Polytech AI — AI-асистент студента НУ «Львівська політехніка»

Polytech AI — це помічник для студентів ЛПНУ, який поєднує:

1. **Сильний системний промпт** (`prompts/`), що дотримується правил університету: академічна доброчесність, антикорупційна політика, безпека, **приватність/GDPR і доступ лише для @lpnu.ua**;
2. **RAG-базу знань про ЛПНУ** (`knowledge-base/` + `rag/`) — структура, навчальний процес, сервіси, проживання, стипендії, Erasmus+, підтримка, вступ тощо, із посиланнями на офіційні джерела (lpnu.ua, student.lpnu.ua);
3. **Застосунок** (`app/`) — CLI-чат і HTTP API, які збирають промпт + релевантний контекст + LLM.

> англ. версія промпта: `prompts/system-prompt.en.md`. Асистент відповідає мовою запиту.

## Архітектура

```
user (@lpnu.ua only)
   │  HTTPS + Bearer (OIDC id_token від IdP ЛПНУ → перевірка домену @lpnu.ua)
   ▼
app/server.py ──► app/auth.py (access control) ──► app/privacy.py (no logs of content, PII scrub)
   │  POST /chat {message}
   ▼
app/rag_runtime.py ──► rag/ Retriever (hybrid: embeddings + BM25, MMR-lite)
   │                 └── rag/index/polytech-index.json (побудований з knowledge-base/*.md)
   ▼
prompts/system-prompt[.en].md  +  retrieved context  +  user message
   ▼
LLM (OpenAI-compatible API; рекомендовано локальний Ollama — privacy)
   ▼
answer + sources
```

**Приватність by design:** зберігається лише @lpnu.ua email у сесійній пам'яті; розмови не логуються й не зберігаються (retention = 0); логи агрегатні, із scrub_pii; `DELETE /me` = erasure (GDPR Art. 17); доступ — лише @lpnu.ua.

## Швидкий старт

```bash
# 1. Зібрати індекс бази знань (чистий stdlib, нічого встановлювати не треба)
python3 -m rag.polytech_rag ingest          # або: python3 rag/polytech_rag/cli.py ingest

# 2. Перевірити retrieval
python3 -m rag.polytech_rag retrieve "Як обрати вибіркові дисципліни?" --k 5

# 3. Чат у CLI (з локальним LLM, напр. Ollama: ollama serve + модель у config)
python3 app/assistant.py --email you@lpnu.ua            # інтерактивний чат
python3 app/assistant.py -q "Де розклад занять?" --mock  # тест pipeline без LLM

# 4. HTTP API
python3 app/server.py        # http://127.0.0.1:8080  (див. нижче)

# 5. Eval retrieval-якості
python3 rag/eval/run_eval.py
```

Кращі ембеддинги (опційно, все ще локально): `pip install sentence-transformers torch`,
тоді `embedding.backend=auto` автоматично підхопить multilingual MiniLM.
Або вкажіть OpenAI-compatible embeddings endpoint: `POLYTECH_EMBED_BASE_URL=http://localhost:11434/v1` і `embedding.backend="http"`.

## Конфігурація — `config/polytech.json`

| Секція | Що налаштовує |
|---|---|
| `paths` | шляхи до KB, промптів, індексу |
| `chunking` / `retrieval` | розмір чанків, top_k, ваги dense/BM25, фільтри |
| `embedding` | backend: `auto` / `hashing` (за замовчуванням, stdlib) / `http` / `sentence-transformers` |
| `llm` | `base_url` (OpenAI-compatible, напр. Ollama `/v1`), `model`, `api_key`, temperature |
| `auth` | `mode: lpnu-oidc`, `allowed_domains: ["lpnu.ua"]`, `oidc_issuer/jwks_url` (env `POLYTECH_OIDC_ISSUER`, `POLYTECH_OIDC_JWKS_URL`) |
| `privacy` | `log_queries/log_bodies: false`, `retention_days: 0`, `store_conversations: false`, `scrub_pii_in_logs: true` |
| `server` | host/port (за замовчуванням 127.0.0.1:8080) |

Деплой на Cloudflare та вибір LLM-провайдера (Workers AI / NVIDIA Build free tier): [docs/deployment.md](docs/deployment.md).

Змінні середовища: `POLYTECH_CONFIG`, `POLYTECH_LLM_BASE_URL`, `POLYTECH_LLM_MODEL`, `POLYTECH_LLM_API_KEY`, `POLYTECH_LLM=mock`, `POLYTECH_EMBED_BACKEND`, `POLYTECH_EMBED_BASE_URL`, `POLYTECH_EMBED_MODEL`, `POLYTECH_ALLOWED_DOMAINS`, `POLYTECH_OIDC_ISSUER`, `POLYTECH_OIDC_JWKS_URL`, `POLYTECH_HOST`, `POLYTECH_PORT`, `POLYTECH_EMAIL`.

## HTTP API

```bash
# health (публічний)
curl http://127.0.0.1:8080/health

# логін: OIDC id_token від IdP ЛПНУ (прод) — або email у dev-режимі на localhost
curl -X POST http://127.0.0.1:8080/auth/login -H 'Content-Type: application/json' \
     -d '{"id_token": "<OIDC_ID_TOKEN>"}'
# -> {"session_token": "...", "email": "you@lpnu.ua"}

# чат (лише з валідною сесією / id_token; лише @lpnu.ua)
curl -X POST http://127.0.0.1:8080/chat -H "Authorization: Bearer $TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"message": "Як поселитися в гуртожиток?"}'
# -> {"answer": "...", "sources": ["https://lpnu.ua/..."], "chunks": [...]}

curl http://127.0.0.1:8080/privacy          # privacy posture цього розгортання
curl -X DELETE http://127.0.0.1:8080/me -H "Authorization: Bearer $TOKEN"   # GDPR erasure
```

## Додавання знань

Додайте файл у `knowledge-base/` з фронтматтером і перезберіть індекс:

```markdown
---
id: kb-16-my-topic
title: Моя тема
lang: uk
topics: [тег1, тег2]
updated: 2026-12-02
sources:
  - https://lpnu.ua/...
---
Текст…
```

```bash
python3 -m rag.polytech_rag ingest
python3 rag/eval/run_eval.py   # додайте питання у rag/eval/eval_questions.json
```

## Як промпт дотримується правил університету

| Правило ЛПНУ | Де у промпті |
|---|---|
| Академічна доброчесність (плагіат, списування, купівля робіт) | §4.1 — асистент навчає, а не пише роботи за студента |
| Антикорупційна програма (нульова толерантність) | §4.2 — відмова від «домовленостей», легальні шляхи |
| Безпека/здоров'я (кризи, 102/103/112) | §4.3 |
| Приватність, GDPR, анонімність, мінімум даних | §4.4 — core value + реалізовано в `app/privacy.py` |
| Доступ лише @lpnu.ua | §2 + `app/auth.py` |
| Рольові обмеження (не чиновник) | §4.5 |
| Цитування джерел, чесність про прогалини в знаннях | §3 |

## Research

`research/raw/` — сирі сторінки офіційних джерел (lpnu.ua тощо), з яких зібрано базу знань (див. `research/SOURCES.md`).

## Дорожня карта
- [ ] Підключити реальний OIDC IdP ЛПНУ (issuer/JWKS) у проді
- [ ] Dense embeddings за замовчуванням (sentence-transformers) + reranker
- [ ] Дистиляція/донавчання: збирати (з згоди!) анонимизовані пари Q&A для fine-tune LoRA поверх базової моделі
- [ ] Мультимовність: повний EN-parallel KB
- [ ] Інтеграція з student.lpnu.ua / VNS (персональний розклад, дедлайни) через офіційні API
