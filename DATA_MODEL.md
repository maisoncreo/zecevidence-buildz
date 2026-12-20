# ZecEvidence — модель данных (SQLite)

Один файл SQLite (`data/zecevidence.sqlite`), режим WAL, `foreign_keys = ON`. Версия схемы в таблице `schema_meta`.

Все денежные суммы — целые числа в затоши (`INTEGER`). Ни одного `REAL` для денег. Все временные метки — ISO-8601 в UTC.

## 1. Таблицы

### 1.1 `schema_meta`
| Поле | Тип | Назначение |
|---|---|---|
| `key` | TEXT PK | имя параметра |
| `value` | TEXT | значение (например `schema_version = 1`) |

### 1.2 `reviews`
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | TEXT PK | UUID v4 |
| `repo_owner` | TEXT NOT NULL | |
| `repo_name` | TEXT NOT NULL | |
| `commit_sha` | TEXT NOT NULL | `CHECK (length(commit_sha) = 40 AND commit_sha GLOB '[0-9a-f]*')` |
| `criteria_version` | TEXT NOT NULL | |
| `criteria_json` | TEXT NOT NULL | структурированные критерии (см. раздел 4) |
| `mode` | TEXT NOT NULL | `CHECK (mode IN ('live','fixture'))` |
| `status` | TEXT NOT NULL | см. раздел 2.1 |
| `created_at` | TEXT NOT NULL | |

Уникальность: `UNIQUE(repo_owner, repo_name, commit_sha, criteria_version)`. Одно и то же состояние кода и критерии не дублируются.

### 1.3 `evidence_items`
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | TEXT PK | `ev_<sha256-prefix>` (детерминировано от содержимого и пути) |
| `review_id` | TEXT NOT NULL | FK → `reviews.id` |
| `kind` | TEXT NOT NULL | `file`, `commit_meta`, `check_status`, `missing` |
| `path` | TEXT | для `file` |
| `blob_sha` | TEXT | git blob SHA |
| `content_sha256` | TEXT | SHA-256 содержимого (для `file`) |
| `line_start` | INTEGER | диапазон для ссылки |
| `line_end` | INTEGER | |
| `excerpt` | TEXT | ограниченный фрагмент (≤ 4 КБ) |
| `source_url` | TEXT | только `https://api.github.com/...` или `https://github.com/...` |
| `observed_at` | TEXT NOT NULL | |
| `mode` | TEXT NOT NULL | `live` или `fixture` |

`CHECK (kind IN ('file','commit_meta','check_status','missing'))`.

### 1.4 `check_results`
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | |
| `review_id` | TEXT NOT NULL | FK |
| `criterion_id` | TEXT NOT NULL | |
| `outcome` | TEXT NOT NULL | `CHECK (outcome IN ('PASS','FAIL','UNKNOWN'))` |
| `evidence_ids` | TEXT NOT NULL | JSON-массив ID свидетельств |
| `reason` | TEXT NOT NULL | |
| `engine_version` | TEXT NOT NULL | |

`UNIQUE(review_id, criterion_id, engine_version)`.

### 1.5 `findings` (AI-интерпретация)
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | TEXT PK | |
| `review_id` | TEXT NOT NULL | FK |
| `inference_call_id` | TEXT NOT NULL | FK → `inference_calls.id` |
| `severity` | TEXT NOT NULL | `CHECK (severity IN ('info','minor','major','blocker'))` |
| `claim` | TEXT NOT NULL | |
| `evidence_ids` | TEXT NOT NULL | JSON-массив; **каждый ID обязан существовать в `evidence_items` этого задания** (проверка на уровне приложения при записи) |
| `limitation` | TEXT NOT NULL | что не подтверждено |
| `remediation` | TEXT | конкретный шаг исправления |

Находка без существующих `evidence_ids` не записывается.

### 1.6 `inference_calls` (журнал стоимости и идемпотентности)
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | TEXT PK | |
| `idempotency_key` | TEXT NOT NULL UNIQUE | `sha256(review_id|criteria_version|evidence_pack_hash|model_id|prompt_version)` |
| `review_id` | TEXT NOT NULL | FK |
| `provider` | TEXT NOT NULL | `overpay` или `fixture` |
| `model_id` | TEXT NOT NULL | |
| `prompt_version` | TEXT NOT NULL | |
| `status` | TEXT NOT NULL | см. раздел 2.4 |
| `attempt` | INTEGER NOT NULL DEFAULT 1 | |
| `max_authorization_cents` | INTEGER NOT NULL | кап, задаётся до вызова |
| `cost_cents_observed` | REAL | из ответа провайдера (единственное место, где допустим дробный цент) |
| `error_code` | TEXT | |
| `started_at` | TEXT NOT NULL | |
| `finished_at` | TEXT | |
| `mode` | TEXT NOT NULL | `live` или `fixture` |

Ограничение: `CHECK (status IN ('in_flight','succeeded','failed_retryable','failed_final','unknown_outcome'))`.

### 1.7 `invoices`
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | TEXT PK | `inv-<random>` |
| `review_id` | TEXT NOT NULL | FK |
| `address` | TEXT NOT NULL UNIQUE | уникальный shielded-адрес на инвойс |
| `expected_zat` | INTEGER NOT NULL | `CHECK (expected_zat > 0)` |
| `pool` | TEXT NOT NULL | `CHECK (pool = 'ironwood')` (в MVP) |
| `state` | TEXT NOT NULL | см. раздел 2.2 |
| `expires_at` | TEXT NOT NULL | |
| `paid_txid` | TEXT UNIQUE | один TXID закрывает не больше одного инвойса |
| `paid_at` | TEXT | |
| `mode` | TEXT NOT NULL | |
| `created_at` | TEXT NOT NULL | |

### 1.8 `observations` (платежи, найденные watch-only)
| Поле | Тип | Ограничения |
|---|---|---|
| `txid` | TEXT NOT NULL | |
| `invoice_id` | TEXT NOT NULL | FK |
| `height` | INTEGER NOT NULL | |
| `zat` | INTEGER NOT NULL | |
| `pool` | TEXT NOT NULL | |
| `to_address` | TEXT NOT NULL | |
| `confirmations` | INTEGER NOT NULL | пересчитывается при каждой синхронизации |
| `state` | TEXT NOT NULL | `seen_mined`, `confirmed`, `orphaned` |
| `verdict` | TEXT NOT NULL | см. раздел 2.3 |
| `first_seen_at` | TEXT NOT NULL | |
| `last_seen_tip` | INTEGER NOT NULL | |

PRIMARY KEY `(txid, invoice_id)`.

### 1.9 `sync_runs`
| Поле | Тип |
|---|---|
| `id` | INTEGER PK AUTOINCREMENT |
| `chain_tip` | INTEGER |
| `mode` | TEXT |
| `started_at` | TEXT |
| `finished_at` | TEXT |
| `outcome` | TEXT (`ok`, `failed`) |

### 1.10 `decisions`
| Поле | Тип | Ограничения |
|---|---|---|
| `id` | TEXT PK | |
| `review_id` | TEXT NOT NULL | FK |
| `reviewer` | TEXT NOT NULL | идентификатор ревьюера (не секрет) |
| `outcome` | TEXT NOT NULL | `accepted`, `rejected`, `needs_work` |
| `is_override` | INTEGER NOT NULL | `CHECK (is_override IN (0,1))` |
| `justification` | TEXT NOT NULL | `CHECK (length(justification) >= 20 OR is_override = 0)` для override |
| `engine_outcome_summary` | TEXT NOT NULL | состояние движка на момент решения |
| `created_at` | TEXT NOT NULL | |

Решения **append-only**: строки не обновляются и не удаляются. Новое решение добавляется, предыдущее помечается в отчёте как замещённое.

### 1.11 `evidence_packs`
| Поле | Тип |
|---|---|
| `id` | TEXT PK |
| `review_id` | TEXT NOT NULL |
| `body_sha256` | TEXT NOT NULL |
| `signature_ed25519` | TEXT NOT NULL |
| `signing_key_id` | TEXT NOT NULL |
| `status` | TEXT (`fixture` или `live`) |
| `created_at` | TEXT |

## 2. Состояния

### 2.1 Задание (`reviews.status`)
`draft` → `evidence_collected` → `checked` → `awaiting_payment` → `paid_ai_pending` → `ai_reviewed` → `awaiting_decision` → `decided` → `packed`.
Ошибки: `failed_evidence` (можно повторить сбор), `failed_ai` (см. раздел 2.4).

### 2.2 Инвойс (`invoices.state`)
`awaiting_payment`, `pending_confirmations`, `paid`, `needs_review`, `expired`, `expired_pending`, `closed_unpaid`.

Допустимые переходы — в `ARCHITECTURE.md`, раздел 4.2. Реализованы в `src/domain/invoiceStates.js` и проверяются тестами.

### 2.3 Вердикты наблюдения (`observations.verdict`)
`ignored_unrelated`, `underpaid`, `overpaid_review`, `wrong_pool`, `ignored_invoice_already_paid`, `ignored_txid_bound_elsewhere`, `pending_confirmations`, `paid`.

### 2.4 Статусы вызова инференса (`inference_calls.status`)
`in_flight` → `succeeded` | `failed_retryable` | `failed_final` | `unknown_outcome`.
`in_flight` при старте процесса переводится в `unknown_outcome` и не перезапускается автоматически.

## 3. Индексы

- `invoices(address)` — UNIQUE.
- `invoices(paid_txid)` — UNIQUE (NULL допускается несколько раз).
- `observations(invoice_id, state)`.
- `inference_calls(idempotency_key)` — UNIQUE.
- `evidence_items(review_id, kind)`.
- `check_results(review_id)`.

## 4. Формат критериев (`criteria_json`)

```json
{
  "criteria_version": "2026-12-v1",
  "items": [
    {
      "id": "C1-readme",
      "title": "README описывает запуск и тесты",
      "check": { "type": "file_exists", "path": "README.md" },
      "required_evidence": ["file"]
    },
    {
      "id": "C2-tests",
      "title": "Есть автоматические тесты",
      "check": { "type": "file_contains", "path": "package.json", "pattern": "\"test\"" },
      "required_evidence": ["file"]
    }
  ]
}
```

Поддерживаемые типы проверок (MVP): `file_exists`, `file_contains` (фиксированная подстрока, без regex), `commit_pinned` (SHA соответствует заданию), `check_status_success` (наблюдаемый статус коммита). Произвольный код в критериях не выполняется.

## 5. Пакет доказательств (JSON, верхний уровень)

```json
{
  "format": "zecevidence-pack",
  "format_version": 1,
  "mode": "fixture",
  "review": { "repo": "...", "commit_sha": "...", "criteria_version": "..." },
  "evidence": [ { "id": "...", "kind": "...", "...": "..." } ],
  "checks": [ { "criterion_id": "...", "outcome": "PASS", "evidence_ids": ["..."] } ],
  "findings": [ { "id": "...", "severity": "...", "evidence_ids": ["..."], "limitation": "..." } ],
  "payment": { "invoice_id": "...", "state": "paid", "txid": "...", "zat": 100000, "pool": "ironwood", "confirmations": 2 },
  "decision": { "outcome": "...", "is_override": false, "justification": null, "reviewer": "..." },
  "inference": { "calls": [ { "id": "...", "status": "...", "cost_cents_observed": 0.0 } ] },
  "signature": { "alg": "Ed25519", "key_id": "...", "body_sha256": "...", "sig": "..." }
}
```

Подпись вычисляется над каноническим JSON тела без поля `signature`. Верификатор отвергает пакет, если `mode` = `fixture`, а в запросе не указано явное принятие fixture-режима.
