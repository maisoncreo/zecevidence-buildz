# ZecEvidence — контракт API

Статус: **контракт проектный.** В фазе 3 реализованы сервисные интерфейсы (`src/services/`) и CLI (`src/cli.js`). HTTP-слой будет поверх этих интерфейсов и не меняет их семантику.

Все ответы JSON. Все денежные поля — целые числа в затоши (`*_zat`) либо центы (`*_cents`). Ошибки — объект `{ "error": { "code", "message" } }`. Коды ошибок стабильны; клиенты сопоставляют по `code`.

Все ответы содержат поле `mode` (`live` или `fixture`) на уровне записи. Ответ, содержащий смесь, помечается `mode: "fixture"`.

## 1. Сервисные интерфейсы (фаза 3)

| Метод | Вход | Выход | Побочные эффекты |
|---|---|---|---|
| `createReview(input)` | `repo`, `commit_sha`, `criteria`, `mode` | `review` | запись в `reviews` |
| `collectEvidence(reviewId)` | `reviewId` | `{ evidence_count, missing[] }` | запись в `evidence_items`, идемпотентно по `(review, path, blob)` |
| `runChecks(reviewId)` | `reviewId` | `{ results[] }` с PASS/FAIL/UNKNOWN | перезапись `check_results` для текущего `engine_version` |
| `createInvoice(reviewId, { expected_zat, ttl_hours })` | | `invoice` | выдаёт уникальный адрес через `addressProvider` |
| `reconcile(feed, now)` | `feed` — список выходов из watch-only | `{ applied[], unchanged[] }` | переходы инвойсов и наблюдений |
| `runInference(reviewId, { model_id })` | | `inference_call` | журнал, идемпотентность, кап |
| `recordDecision(reviewId, input)` | `outcome`, `justification`, `is_override`, `reviewer` | `decision` | append-only |
| `buildPack(reviewId)` | | `pack` | запись `evidence_packs` |
| `verifyPack(packJson, publicKey, { allowFixture })` | | `{ ok, checks[] }` | нет |

## 2. HTTP-эндпоинты (план)

Базовый путь: `/api/v1`. Только `127.0.0.1`. Без аутентификации MVP-демо; для публичного доступа нужна аутентификация (вне MVP).

| Метод | Путь | Назначение | Статусы |
|---|---|---|---|
| `POST` | `/reviews` | создать задание | `201`, `400 invalid_commit_sha`, `400 invalid_criteria` |
| `GET` | `/reviews/{id}` | состояние задания | `200`, `404` |
| `POST` | `/reviews/{id}/evidence` | собрать свидетельства | `200`, `502 evidence_source_unavailable` |
| `POST` | `/reviews/{id}/checks` | запустить движок | `200` |
| `POST` | `/reviews/{id}/invoices` | создать инвойс | `201`, `409 review_not_checked` |
| `GET` | `/invoices/{id}` | состояние инвойса (без UFVK) | `200`, `404` |
| `POST` | `/reviews/{id}/ai-review` | запустить AI-ревью (только после оплаты). Синхронный ответ. В LIVE — ровно один платный заказ Overpay при включённом `--enable-live-ai` | `200` (тело: `call_id`, `reused`, `accepted`, `rejected`, `cost`), `402 payment_required`, `409 inference_in_flight`, `409 live_budget_exhausted`, `409 unknown_outcome_requires_reconcile`, `429 cap_exceeded`, `503 live_ai_disabled` |
| `POST` | `/reviews/{id}/ai-reconcile` | сверить вызов в `unknown_outcome` (`{call_id}`). Только GET заказа, новый заказ не создаётся | `200` (`status`: `succeeded` / `failed_final` / `unknown_outcome`), `409 reconcile_not_needed`, `409 reconcile_no_reference`, `503 live_ai_disabled` |
| `GET` | `/reviews/{id}/findings` | находки AI с ссылками | `200` |
| `POST` | `/reviews/{id}/decision` | решение человека. История append-only: каждое решение — новая запись, актуальным считается последнее. Повторное решение не отклоняется (`201`). Переопределение (`is_override`) требует обоснование не короче 20 символов | `201`, `400 justification_required`. Код `decision_exists` не используется |
| `POST` | `/reviews/{id}/pack` | собрать и подписать пакет | `201`, `409 not_decided` |
| `GET` | `/reviews/{id}/pack` | скачать пакет | `200`, `404` |

## 3. Поля (ключевые)

### `Review`
```json
{ "id": "rev_…", "repo": "owner/name", "commit_sha": "40 hex", "criteria_version": "…",
  "status": "checked", "mode": "fixture", "created_at": "…" }
```

### `Invoice` (публичная проекция)
```json
{ "id": "inv-…", "review_id": "rev_…", "address": "utest1…", "expected_zat": 100000,
  "expected_zec": "0.00100000", "pool": "ironwood", "state": "pending_confirmations",
  "confirmations": 2, "paid_txid": null, "expires_at": "…", "mode": "live" }
```
Поле `memo` **не** выдаётся и не требуется.

### `InferenceCall`
```json
{ "id": "inf_…", "status": "succeeded", "provider": "overpay", "model_id": "…",
  "max_authorization_cents": 25, "cost_cents_observed": 0.0009, "attempt": 1, "mode": "live" }
```

### `Finding`
```json
{ "id": "fnd_…", "severity": "major", "claim": "…", "evidence_ids": ["ev_…"],
  "limitation": "…", "remediation": "…", "source": "ai_interpretation" }
```
Поле `source` всегда `ai_interpretation`. Свидетельства имеют `source: "evidence"`, решения — `source: "human_decision"`.

### `Decision`
```json
{ "id": "dec_…", "outcome": "needs_work", "is_override": false, "justification": null,
  "reviewer": "…", "created_at": "…" }
```
Для `is_override: true` поле `justification` обязательно, не короче 20 символов.

## 4. Гарантии

- `POST /invoices` и `POST /ai-review` **не** идемпотентны по телу. Клиент передаёт заголовок `Idempotency-Key`. Повтор с тем же ключом возвращает сохранённый ответ, без нового вызова провайдера или нового инвойса.
- `POST /ai-review` возвращает `402`, если инвойс не в состоянии `paid`. Это проверка на сервере, не на клиенте.
- LIVE AI: бюджет `--ai-max-orders` (по умолчанию 1) считается по всей базе сервера. Вызов, который мог дойти до Overpay (есть `provider_ref`, либо статус `in_flight`/`succeeded`/`unknown_outcome`), тратит бюджет. Ошибка до отправки (`failed_retryable`) бюджет не тратит. Автоматического повтора платного заказа нет никогда: `unknown_outcome` сверяется только через `/ai-reconcile`.
- Ни один эндпоинт не возвращает UFVK, spending-ключи, мнемонику или ключ провайдера.
- Ошибки провайдера не раскрывают внутренний ключ, полный ответ провайдера или стек.

## 5. Коды ошибок (стабильные)

`invalid_commit_sha`, `invalid_criteria`, `review_not_found`, `review_not_checked`, `evidence_source_unavailable`, `payment_required`, `inference_in_flight`, `cap_exceeded`, `justification_required`, `not_decided`, `unknown_outcome_requires_reconcile`, `fixture_mode_not_allowed`, `live_budget_exhausted`, `live_ai_disabled`, `listing_min_exceeds_cap`, `provider_rejected`, `order_outcome_unknown`.

## 6. Ревизии (ZCASH-010-R1)

Ревизия — новый обзор той же пары «коммит + критерии», связанный с оригиналом через `base_review_id` и `revision_no`. Оригинал, его доказательства, результаты, решение и пакет не меняются.

| Метод и путь | Назначение | Ошибки |
|---|---|---|
| `POST /reviews/{id}/revisions` | создать ревизию оригинала (201) | `revision_of_revision` (409) |
| `POST /reviews/{id}/evidence` | собрать доказательства ревизии (читает GitHub, пагинация) | `review_decided` (409) для решённого обзора |
| `POST /reviews/{id}/checks` | проверки ревизии под текущим движком | `review_decided` (409) |
| `POST /reviews/{id}/revalidate-findings` | переоценить исторические находки оригинала на доказательствах ревизии | `not_a_revision` (409) |
| `GET /reviews/{id}/comparison` | сравнение с оригиналом: критерии, полнота, доказательства, находки | `not_a_revision` (409) |

Правила:
- Ревизия не создаёт счёт (`payment_inherited`, 409) и не запускает платный AI (`revision_ai_not_authorized`, 409). Оплата берётся у оригинала.
- Находки оригинала не копируются как новый вывод ИИ: в сравнении они помечены `historical_ai_interpretation`. Находка «сохранена» только если все цитируемые записи доказательств существуют в ревизии с тем же содержимым; иначе «устарела».
- Решение человека создаётся только явным запросом `POST /reviews/{id}/decision`; система его не создаёт.
- `GET /reviews/{id}` для ревизии содержит `base_review_id`, `revision_no`, `revisions` и `collection` (полнота последнего сбора: страницы, записи, total_count, complete, reason).
