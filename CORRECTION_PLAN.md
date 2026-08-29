# Correction Plan — Root-Cause Fixes

## Purpose and exit condition

This document converts the confirmed findings in [`ROOT_CAUSE_ANALYSIS.md`](./ROOT_CAUSE_ANALYSIS.md) into an implementation sequence and records its final execution status. Runtime evidence remains in the root-cause analysis.

The correction phase is complete only when:

- The 11 characterization tests pass for the same behavioral assertions that failed against the baseline.
- Real PostgreSQL and Redis integration tests confirm transaction, concurrency, cache, and HTTP behavior.
- Existing unit and e2e tests still pass.
- Build and TypeScript checks pass.
- Every touched file passes non-mutating ESLint and Prettier checks.
- No unrelated production cleanup, dependency upgrade, endpoint, or architecture change is introduced.
- Each case in `ROOT_CAUSE_ANALYSIS.md` reaches `regression-verified` or has an explicit residual-risk decision.

## Execution status

| Block                               | Status                            | Evidence                                                                  |
| ----------------------------------- | --------------------------------- | ------------------------------------------------------------------------- |
| B1 — Atomic orders and stock        | Completed and regression-verified | CS-02, CS-03, CS-04, CS-11 and B1-N01 pass; see `ROOT_CAUSE_ANALYSIS.md`  |
| B2 — Redis cache correctness        | Completed and regression-verified | CS-01, CS-13, B2-N01 and B2-N02 pass; see `ROOT_CAUSE_ANALYSIS.md`        |
| B3 — Bounded payment flow           | Completed and regression-verified | CS-05, CS-06 and B3-N01 pass; see `ROOT_CAUSE_ANALYSIS.md`                |
| B4 — Validation and truthful errors | Completed and regression-verified | CS-07, CS-10 and B4-N01 pass; see `ROOT_CAUSE_ANALYSIS.md`                |
| B5 — Safe response graphs           | Completed and regression-verified | CS-08, CS-09 and B5-N01 through B5-N04 pass; see `ROOT_CAUSE_ANALYSIS.md` |

## Scope decisions

### Required corrections

| Block                               | Cases                      | Outcome                                                                                                                          |
| ----------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| B1 — Atomic orders and stock        | CS-02, CS-03, CS-04, CS-11 | Order creation and cancellation commit completely or roll back completely; concurrent stock cannot be oversold                   |
| B2 — Redis cache correctness        | CS-01, CS-13               | Redis is the active backend; cache identity includes the normalized query; product mutations invalidate prior search generations |
| B3 — Bounded payment flow           | CS-05, CS-06               | Persistent failure terminates after a small deterministic retry budget and returns an actionable service-unavailable response    |
| B4 — Validation and truthful errors | CS-07, CS-10               | Invalid input is rejected at the HTTP boundary and batch failures are not reported as success                                    |
| B5 — Safe response graphs           | CS-08, CS-09               | Full-order responses are acyclic and category trees traverse a safe, explicitly loaded hierarchy                                 |

### Deferred or out of scope

- **CS-12:** retain the performance measurements as a residual risk. Do not add concurrency, queues, or arbitrary limits unless a required latency or non-termination symptom is reproduced.
- **CS-14:** do not replace `synchronize: true` with a migration system as part of this challenge fix.
- **CS-15:** improve coverage only through tests required for the confirmed cases; do not start a general coverage initiative.
- Baseline lint cleanup remained deferred during B1–B5. After all behavioral blocks passed, the user explicitly authorized a separate final non-functional cleanup; it introduced no API or architectural change.

## Implementation sequence

<!-- mermaid:id=target_correction_sequence -->

```mermaid
flowchart LR
  accTitle: Correction blocks and verification sequence
  baseline[11 failing characterization tests] --> b1[B1 Atomic orders and stock]
  b1 --> g1{Block regressions pass}
  g1 -->|yes| b2[B2 Redis cache identity and invalidation]
  b2 --> b3[B3 Bounded payment retries]
  b3 --> b4[B4 Validation and truthful errors]
  b4 --> b5[B5 Acyclic responses and safe category tree]
  b5 --> gate[Full build tests evidence and diff gate]
  gate --> report[Verified diagrams and HTML report]
  g1 -->|no| revise[Revise only current block]
  revise --> b1
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef gate fill:#FFF7E6,stroke:#D97706,color:#78350F
  class b1,b2,b3,b4,b5 intervention
  class g1,gate gate
```

The blocks are intentionally sequential. B1 changes the persistence boundary and has the highest data-integrity risk. Later blocks should not be mixed into that diff.

## B1 — Atomic order creation, cancellation, and stock

### Selected correction

Inject TypeORM `DataSource` into `OrdersService` and execute order creation and cancellation through `dataSource.transaction`. Inside the callback, obtain all repositories from the transaction's `EntityManager`; do not call repository methods that use the non-transactional injected repositories.

For creation:

1. Validate the user inside the transaction.
2. Aggregate requested quantity by product ID so duplicated items cannot bypass stock validation.
3. Lock all required product rows with `pessimistic_write`, ordered by product ID to reduce deadlock risk.
4. Validate that every product exists and has enough aggregate stock.
5. Create the pending order, items, total, and stock changes with transaction-local repositories.
6. Commit once and load the final response after commit.

For cancellation:

1. Lock the order row and confirm it is still pending.
2. Load its items.
3. Lock affected products in stable product-ID order.
4. Restore stock and set the order to cancelled in the same transaction.
5. Roll back every restoration if any write fails.

<!-- mermaid:id=target_order_integrity_flow -->

```mermaid
flowchart LR
  accTitle: Proposed atomic order and cancellation flow
  request[Create or cancel request] --> tx[Begin PostgreSQL transaction]
  tx --> lock[Lock order and product rows in stable order]
  lock --> validate[Validate user status and aggregate stock]
  validate -->|valid| writes[Persist order items stock and status]
  writes --> commit[Commit once]
  validate -->|invalid or write fails| rollback[Rollback every change]
  commit --> response[Return consistent order]
  rollback --> error[Return actionable error]
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class tx,lock intervention
  class commit,rollback,response,error outcome
```

### Why this option

- A transaction alone fixes partial writes but not overselling; row locks are also required.
- A process-local mutex would fail with multiple NestJS instances and is rejected.
- Optimistic version columns or serializable isolation are valid alternatives, but add retry/version semantics not required by this small multi-item workflow.
- Atomic conditional decrements become complicated for multi-product orders and rollback; deterministic row locks keep the correction localized and explicit.

### Expected files

- `src/orders/orders.service.ts`
- Characterization test wiring if required by the new `DataSource` dependency; case IDs and behavioral assertions remain unchanged.
- Integration coverage under `test/characterization/` for real rollback and concurrent stock.

### Block gate

- CS-02, CS-03, CS-04, and CS-11 pass.
- A synchronized two-request test accepts exactly one order against stock 1.
- A later-item failure leaves no order, item, or stock mutation.
- Cancellation failure leaves both order status and every stock value unchanged.
- No open transaction, connection, or test handle remains.

## B2 — Redis backend, cache identity, and invalidation

### Selected correction

1. Replace the ignored `store` option with the installed Nest cache provider's supported `stores` option.
2. Honor `REDIS_DB` from the supplied environment instead of hard-coding DB 0.
3. Use the literal `product-search` key as a shared generation token.
4. Build result keys from generation plus normalized query, for example `product-search:<generation>:<query>`.
5. Rotate the generation token after product creation or removal. Old entries become unreachable and expire naturally within the existing TTL.
6. Verify TTL units through Redis `PTTL`; do not assume adapter semantics.

Stock-only updates do not change name or description and therefore do not invalidate search results.

<!-- mermaid:id=target_cache_flow -->

```mermaid
flowchart LR
  accTitle: Proposed Redis cache flow
  query[Normalized search query] --> version[Read product-search generation from Redis]
  version --> key[Build generation plus query cache key]
  key --> lookup{Redis hit}
  lookup -->|yes| cached[Return matching cached result]
  lookup -->|no| postgres[Query PostgreSQL and filter]
  postgres --> store[Store result with bounded TTL]
  mutation[Create or remove product] --> rotate[Rotate product-search generation]
  rotate --> version
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class version,key,rotate intervention
  class cached,store outcome
```

### Why generation-based invalidation

- Query-specific keys are necessary to prevent Alpha results from satisfying Beta.
- Deleting one known key is insufficient once keys include arbitrary queries.
- Redis key scanning introduces backend-specific operational behavior.
- A generation token invalidates all prior search variants atomically without clearing unrelated cache entries.

### Expected files

- `src/app.module.ts`
- `src/products/products.service.ts`
- Cache integration tests in `test/characterization/api.characterization-spec.ts`

### Block gate

- CS-01 and CS-13 pass.
- Alpha then Beta returns two correct query-specific results.
- A product mutation makes the next relevant search observe PostgreSQL state.
- Redis DB from `REDIS_DB` contains generation/result keys and records GET/SET activity.
- A repeated identical query hits Redis and its `PTTL` is positive and bounded.
- Application shutdown disconnects the configured store.

## B3 — Bounded and deterministic payment retries

### Selected correction

- Replace `maxRetries = 1000` with three total attempts.
- Retain a short fixed retry delay only between failed attempts; never wait after the final failure.
- Track the last `Error` safely without non-null assertion.
- On exhaustion, return an HTTP 503 `ServiceUnavailableException` with the payment-service message.
- Preserve successful confirmation and transaction ID behavior.
- Keep randomness controlled only in tests with fake timers; do not add a new payment architecture.

### Expected files

- `src/orders/orders.service.ts`
- `test/characterization/orders.characterization-spec.ts`
- HTTP assertion in the API characterization suite

### Block gate

- CS-05/CS-06 regression passes with persistent failure under fake timers.
- Exactly three attempts occur.
- Total virtual duration stays below two seconds.
- The last failure produces 503 and a meaningful body.
- First-attempt and later-attempt success both confirm the order once.

## B4 — Runtime validation and truthful batch failures

### Selected correction

- Enable global `whitelist: true` and `forbidNonWhitelisted: true` alongside transformation.
- Replace inline controller body/query types with small DTOs:
  - optional positive integer `userId` query;
  - enum-backed order status body;
  - non-empty integer `productIds` array.
- Strengthen `CreateOrderDto` with integer IDs and `ArrayNotEmpty`.
- Remove the per-item exception swallowing in batch processing. A missing or failed product propagates its accurate Nest exception; `success: true` is returned only when every requested item completes.
- Do not introduce a global exception framework.

### Expected files

- `src/main.ts`
- `src/orders/dto/create-order.dto.ts`
- Focused new DTO files under existing `src/orders/dto/` and `src/products/dto/`
- `src/orders/orders.controller.ts`
- `src/products/products.controller.ts`
- `src/products/products.service.ts`

### Block gate

- CS-07 and CS-10 pass.
- Non-numeric user ID, invalid status, missing/empty batch IDs, empty order items, non-integer IDs, and extra properties return 400 before PostgreSQL/service execution.
- Valid existing payloads retain their current successful response shape.
- A mixed batch cannot return `success: true`.

## B5 — Acyclic order details and safe category traversal

### Selected correction

For full order details, return the loaded order graph directly as a plain acyclic response. Do not attach `latestOrder` back to the user and do not use JSON stringify/parse as a serializer.

For categories, load the required category set explicitly, build a parent-to-children adjacency map, and create only the requested descendant subtree. Maintain a visited set so malformed cyclic data terminates with an actionable error instead of recursion. Do not recursively embed ancestors into every child.

### Why not the smallest line deletion only

Removing the parent recursion would fix the reproduced one-child crash, but the current one-level relation load would still produce incomplete deeper trees and would not guard malformed cycles. A localized flat-query traversal handles both without changing modules, entities, or endpoint shape.

### Expected files

- `src/orders/orders.service.ts`
- `src/products/products.service.ts`
- Existing product/order characterization tests, with fixture wiring adjusted only if the internal query seam changes

### Block gate

- CS-08 and CS-09 pass.
- `GET /orders/:id/full` serializes successfully and contains no back-reference cycle.
- Root, child, grandchild, leaf, missing category, and controlled cyclic category fixtures terminate deterministically.
- The successful response remains an order object and a descendant category tree respectively.

## Test and verification strategy

### Per-block loop

1. Record `git status` and the intended file list.
2. Start PostgreSQL and Redis without deleting volumes.
3. Reset only test tables and the selected Redis DB.
4. Implement one block.
5. Run its targeted characterization tests first.
6. Run the closest normal-flow tests.
7. Inspect PostgreSQL/Redis state where applicable.
8. Run TypeScript, build, touched-file lint, and touched-file Prettier checks.
9. Update each case record and add its verified corrected-flow diagram.
10. Review the diff before starting the next block.

If a correction changes a test seam, only fixture/wiring may change. The case ID, expected external behavior, and original regression assertion must not be weakened.

### Final commands

```bash
node node_modules/jest/bin/jest.js \
  --config test/jest-characterization.json \
  --runInBand --no-cache --detectOpenHandles

node node_modules/jest/bin/jest.js --runInBand --detectOpenHandles
node node_modules/jest/bin/jest.js \
  --config test/jest-e2e.json \
  --runInBand --no-cache --detectOpenHandles

pnpm build
node node_modules/typescript/bin/tsc --noEmit
pnpm exec eslint "{src,test}/**/*.ts"
pnpm exec prettier --check "src/**/*.ts" "test/**/*.ts"
```

The final lint and format commands are non-mutating checks. The repository's `pnpm run lint` remains unsuitable as a verification command because it includes `--fix`.

## Traceability matrix

| Case     | Primary correction                       | Required proof                                   |
| -------- | ---------------------------------------- | ------------------------------------------------ |
| CS-01    | Query/generation cache key               | Distinct queries and post-mutation search        |
| CS-02    | Transaction-local writes                 | Complete rollback after later-item failure       |
| CS-03    | Awaited transactional stock writes       | Request cannot complete before stock persistence |
| CS-04    | Stable pessimistic product locks         | Exactly one success against stock 1              |
| CS-05/06 | Three-attempt retry budget and 503       | Fake-timer bound plus success/retry cases        |
| CS-07    | Fail-fast batch semantics                | Mixed batch cannot report success                |
| CS-08    | Acyclic response mapping                 | HTTP serialization succeeds                      |
| CS-09    | Explicit flat hierarchy plus visited set | Deep tree and cycle termination                  |
| CS-10    | Runtime DTOs and strict global pipe      | Invalid inputs return 400 at boundary            |
| CS-11    | Transactional cancellation               | Midway failure restores no partial state         |
| CS-13    | Supported Redis `stores` configuration   | Redis keys, commands, DB, TTL, shutdown          |

## Delivery artifacts

After all blocks pass:

1. Update `ROOT_CAUSE_ANALYSIS.md` with selected alternatives, source references, after-state evidence, residual risks, and `regression-verified` statuses.
2. Add paired current/corrected Mermaid diagrams with stable node IDs.
3. Generate self-contained `ANALYSIS_REPORT.html` from the Markdown evidence; no NestJS runtime dependency is allowed.
4. Run the complete verification gate and inspect the final diff.
5. Do not commit, push, open a PR, or publish the HTML without explicit user instruction.

## Final delivery status

| Gate                                  | Result                                   |
| ------------------------------------- | ---------------------------------------- |
| B1 through B5                         | Completed and regression-verified        |
| Characterization                      | 3 suites, 33 tests passed                |
| Existing unit/e2e                     | 1 test passed in each suite              |
| Build and TypeScript                  | Passed                                   |
| ESLint and Prettier                   | Passed in non-mutating check mode        |
| Corrected-flow diagrams               | Present and statically validated         |
| Self-contained `ANALYSIS_REPORT.html` | Generated locally; no runtime dependency |
