# Root Cause Analysis — Reproduction Baseline

## Purpose and scope

This document records controlled runtime reproductions against baseline commit `4fd0bbf6ab53b83e96867454dd17e1005c9b46f3` and the cumulative verification of each correction block.

The investigation followed [`EXECUTION_PLAN.md`](./EXECUTION_PLAN.md), and corrections follow [`CORRECTION_PLAN.md`](./CORRECTION_PLAN.md) plus the constraints in [`AGENTS.md`](./AGENTS.md). Baseline evidence remains separated from verified after-state evidence.

## Runtime baseline

| Component                | Verified value                                             |
| ------------------------ | ---------------------------------------------------------- |
| Node.js                  | `22.18.0`                                                  |
| pnpm                     | `10.15.1`                                                  |
| Docker                   | `29.7.2`                                                   |
| Docker Compose           | `5.4.0`                                                    |
| PostgreSQL               | `17.4-alpine`, healthy                                     |
| Redis                    | `7-alpine`, healthy                                        |
| API                      | NestJS host process on port `3000`                         |
| Root endpoint            | `200`, `Hello World!`, 19 ms initial observation           |
| Generated tables         | `users`, `products`, `categories`, `orders`, `order_items` |
| Redis DB 0/1 at baseline | Empty                                                      |

The supplied Compose file runs PostgreSQL and Redis only. The NestJS API ran on the host as described by the repository setup.

## Executive result

- All P0/P1 candidates were reproduced through HTTP, controlled unit tests, or both.
- Eleven deterministic characterization tests originally failed against the baseline for the expected reasons; the expanded final suite now passes 33/33.
- Cache behavior has two independent causes: a shared search key and a Redis configuration option ignored by Nest's cache provider.
- Order creation can leave partial data and can oversell stock under concurrent requests.
- Payment retries can represent 200 seconds of virtual wait under persistent failure.
- Full-order serialization and category-tree traversal deterministically return generic 500 responses.
- Batch processing deterministically reports success after an item failure.
- Several invalid inputs reach PostgreSQL or service internals and become vague 500 errors.
- Batch latency is approximately linear in input size; it is a measured risk, not yet a confirmed cause of a non-completing request.

## Block implementation summary

This table is the concise cumulative view of each correction block. Detailed reproduction evidence and technical decisions remain in the case sections below.

| Block                               | Confirmed root cause                                                                                                                                         | Modification                                                                                                                                           | Verification evidence                                                                                   | Status              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ------------------- |
| B1 — Atomic orders and stock        | Order, item, total, and stock writes were independent; stock updates were not awaited; concurrent requests read the same stock; cancellation had no rollback | Added TypeORM transactions, stable-order PostgreSQL pessimistic locks, aggregate quantity validation, awaited writes, and transactional cancellation   | CS-02, CS-03, CS-04, CS-11 and B1-N01 pass: 3 unit characterizations and 5 PostgreSQL/HTTP integrations | Regression verified |
| B2 — Redis cache correctness        | Nest ignored the singular `store` option and used memory cache; every query shared `product-search`; mutations did not invalidate prior results              | Attached the existing Redis adapter through `stores`, honored `REDIS_DB`, added normalized generation-plus-query keys, TTL, invalidation, and shutdown | CS-01, CS-13, B2-N01 and B2-N02 pass: 4 unit checks and 2 Redis/HTTP integrations                       | Regression verified |
| B3 — Bounded payment flow           | Payment allowed 1,000 attempts with duplicated waits and random intermittent latency                                                                         | Limited payment to three total attempts, waits only between failures, safely normalizes the last error, and returns HTTP 503 on exhaustion             | CS-05, CS-06 and B3-N01 pass: 3 deterministic unit checks and 1 HTTP integration                        | Regression verified |
| B4 — Validation and truthful errors | Runtime validation was incomplete and batch item failures were swallowed while returning success                                                             | Enabled strict global validation, added focused query/body DTOs and integer/non-empty constraints, and made batch processing fail fast                 | CS-07, CS-10 and B4-N01 pass: 1 unit characterization and 6 HTTP integrations                           | Regression verified |
| B5 — Safe response graphs           | Full-order enrichment created an explicit circular reference; category traversal followed unloaded parents and lacked safe cycle handling                    | Returned the loaded acyclic order directly and built descendant trees from a flat category index with branch-local cycle protection                    | CS-08, CS-09 and B5-N01 through B5-N04 pass: 5 unit checks and 3 HTTP integrations                      | Regression verified |

## Status matrix

| ID    | Status                           | Reproduction                                                 | Confirmed cause                                                                                   | Characterization test                             |
| ----- | -------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| CS-01 | Regression verified — B2         | Search Alpha, then Beta/Gamma returned Alpha                 | Literal `product-search` key ignores query and lacks mutation invalidation                        | Unit plus Redis/HTTP integration evidence         |
| CS-02 | Regression verified — B1         | Failed second item left order, first item, and reduced stock | Independent writes without transaction                                                            | `api.characterization-spec.ts`                    |
| CS-03 | Regression verified — B1         | Controlled stock promise showed order completes first        | `updateStock` promise is not awaited                                                              | `orders.characterization-spec.ts`                 |
| CS-04 | Regression verified — B1         | Two simultaneous requests both returned 201 with stock 1     | Read-check-write has no lock or atomic stock predicate                                            | Unit plus PostgreSQL barrier integration evidence |
| CS-05 | Regression verified — B3         | Persistent failure represented 200,000 ms virtual duration   | `maxRetries = 1000` plus two waits per failed attempt                                             | Unit plus HTTP integration evidence               |
| CS-06 | Regression verified — B3         | 30 calls all succeeded; 5 had extra retry latency            | Random failure creates intermittent latency; terminal errors were not observed in normal sampling | `orders.characterization-spec.ts`                 |
| CS-07 | Regression verified — B4         | Mixed batch returned 201 and `success: true`                 | Inner catch swallows item error and retains success response                                      | Unit plus HTTP integration evidence               |
| CS-08 | Regression verified — B5         | Valid full-order request returned generic 500                | Explicit circular reference followed by `JSON.stringify`                                          | Unit plus HTTP integration evidence               |
| CS-09 | Regression verified — B5         | Root with one child returned generic 500                     | Child recursion follows an unloaded `parent` relation                                             | Unit plus HTTP integration evidence               |
| CS-10 | Regression verified — B4         | Invalid query/status returned 500; empty order returned 201  | Missing runtime DTO/pipe boundaries; global pipe only enables transform                           | `api.characterization-spec.ts`                    |
| CS-11 | Regression verified — B1         | First stock restore remains when second restore rejects      | Per-product updates and status save have no transaction                                           | Unit plus forced PostgreSQL rollback evidence     |
| CS-12 | Measured risk                    | 10: 53 ms; 100: 356 ms; 500: 1.555 s                         | Sequential per-ID read/write loop; severe symptom not confirmed at tested sizes                   | Not added; P2 measurement only                    |
| CS-13 | Regression verified — B2         | Redis had connection but no GET/SET and no cache keys        | `store` singular is ignored; Nest expects `stores` and creates memory cache                       | `api.characterization-spec.ts`                    |
| CS-14 | Confirmed configuration behavior | Startup created all five tables                              | TypeORM `synchronize: true` mutates schema at startup                                             | Out of challenge fix scope unless required        |
| CS-15 | Confirmed coverage gap           | Existing tests cover only root endpoint                      | Domain behavior has no baseline regression coverage                                               | Addressed by separated characterization suite     |

## Reproduced cache flow

<!-- mermaid:id=reproduced_cache_flow -->

```mermaid
flowchart LR
  accTitle: Reproduced cache flow
  queryA["Search Alpha"] --> service["ProductsService"]
  service -->|miss| memory["In-memory cache"]
  service -->|load all and filter| postgres["PostgreSQL"]
  service -->|set literal product-search| memory
  queryB["Search Beta or Gamma"] --> service
  memory -->|same key hit| wrong["Alpha result returned"]
  service -.->|creates then discards| adapter["Redis adapter connection"]
  adapter -.->|no GET or SET| redis["Redis remains empty"]
  classDef risk fill:#FDECEC,stroke:#C62828,color:#7F1D1D
  classDef symptom fill:#FFF7E6,stroke:#D97706,color:#78350F
  class memory risk
  class wrong,redis symptom
```

### CS-01 — Search cache identity and invalidation

Fixture:

- Alpha Product, Beta Product, and later Gamma Product.
- Redis DB 0 and 1 flushed before the sequence.

Observed sequence:

| Request                                           | Status | Result |
| ------------------------------------------------- | ------ | ------ |
| `GET /products/search?q=Alpha`                    | 200    | Alpha  |
| `GET /products/search?q=Beta`                     | 200    | Alpha  |
| Create Gamma, then `GET /products/search?q=Gamma` | 200    | Alpha  |

Cause:

- `ProductsService.searchProducts` always uses `product-search`.
- Product creation/deletion does not invalidate the search entry.

### CS-13 — Redis configured but not used as the cache backend

Observed evidence:

- The Nest process maintained an established TCP connection to Redis.
- Redis DB 0 and DB 1 contained zero keys after repeated cache hits.
- Redis command statistics contained connection metadata, `PING`, inspection, and reset commands, but no `GET` or `SET`.
- Search results were still cached between requests, proving an in-process fallback.

Cause:

- `AppModule` returns `store: await redisStore(...)`.
- Installed `@nestjs/cache-manager` 3.1.0 reads `options.stores`, not `options.store`.
- With no recognized `stores`, Nest calls `createCache` with its default in-memory store.
- The eagerly created Redis adapter remains connected but is not attached to the active cache.

## B2 verified corrected Redis cache flow

<!-- mermaid:id=verified_cache_flow -->

```mermaid
flowchart LR
  accTitle: Verified corrected Redis cache flow
  query[Normalize search query] --> generation[Read product-search generation from Redis]
  generation --> key[Build generation plus query key]
  key --> lookup{Redis lookup}
  lookup -->|hit| cached[Return matching cached result]
  lookup -->|miss| postgres[Load and filter PostgreSQL]
  postgres --> store[Store result with 60 second TTL]
  mutation[Create or remove product] --> rotate[Rotate generation UUID]
  rotate --> generation
  rotate --> stale[Previous result keys expire unreachable]
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class query,generation,key,rotate intervention
  class cached,store,stale outcome
```

Selected correction:

- `AppModule` now exposes the installed legacy Redis adapter through the `stores` contract expected by Nest cache-manager, including `delete`, `clear`, event forwarding, and deterministic disconnect.
- The adapter reads `REDIS_DB` and defaults consistently with `.env.sample` to DB 1.
- Search input is trimmed and lower-cased before becoming part of a generation-scoped cache key.
- Product creation and removal rotate a UUID generation token; previous result entries remain isolated and expire under the existing 60-second TTL.
- Empty result arrays are valid cache hits rather than forced PostgreSQL misses.

Implementation points:

- Redis adapter compatibility and configured DB: `src/app.module.ts:17` and `src/app.module.ts:46`.
- Mutation invalidation: `src/products/products.service.ts:46` and `src/products/products.service.ts:59`.
- Generation lifecycle: `src/products/products.service.ts:65`.
- Query normalization and result key: `src/products/products.service.ts:82`.

Verified after-state:

| Case   | Verification                                                                                                                       |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| CS-01  | Alpha and Beta return distinct results; creating Gamma rotates the generation and the next Gamma search observes PostgreSQL state  |
| CS-13  | Redis DB 1 contains the generation/result keys during the test, DB 0 remains empty, and result `PTTL` is positive and at most 60 s |
| B2-N01 | `Alpha` and `alpha` reuse one normalized cache entry; the repository is queried once                                               |
| B2-N02 | Removing a product rotates the generation and prevents the prior cached result from being returned                                 |

Additional runtime evidence:

- Redis command statistics recorded `GET`, `SET`, `DEL`, `PTTL`, `FLUSHDB`, `SELECT`, and `QUIT` calls.
- The targeted HTTP suite passed with `--detectOpenHandles` and without `--forceExit`, proving that the configured cache client disconnects when Nest closes.
- No dependency, endpoint, DTO, entity, or public response contract changed in B2.

Alternatives rejected:

- Clearing all Redis data after each product mutation would affect unrelated cache domains.
- Scanning and deleting query keys introduces backend-specific operational cost and race windows.
- Adding another Redis package was unnecessary because a small compatibility wrapper safely adapts the already installed store.

## Reproduced order and stock integrity flow

<!-- mermaid:id=reproduced_order_integrity_flow -->

```mermaid
flowchart LR
  accTitle: Reproduced order and stock integrity flow
  request["POST order"] --> order["Insert pending order"]
  order --> validate["Validate item"]
  validate -->|valid| item["Insert item"]
  item --> stock["Start stock update without await"]
  stock --> validate
  validate -->|later item fails| failure["Return 400"]
  failure --> partial["Order, item and stock remain"]
  concurrent["Two concurrent orders"] --> read["Both read stock 1"]
  read -->|no lock| accepted["Both return 201"]
  accepted --> oversold["Sold 2, final stock 0"]
  classDef risk fill:#FDECEC,stroke:#C62828,color:#7F1D1D
  classDef symptom fill:#FFF7E6,stroke:#D97706,color:#78350F
  class stock,read risk
  class partial,accepted,oversold symptom
```

### CS-02 — Partial order persistence

Request contained:

1. Product with stock 5, quantity 2.
2. Product with stock 0, quantity 1.

Observed response: `400 Not enough stock for Out Of Stock`, 126 ms.

Observed database state after the error:

```text
order=1,status=pending,total=0.00
item=1,order=1,product=1,qty=2
product=1,name=In Stock,stock=3
product=2,name=Out Of Stock,stock=0
```

Cause: order, item, total, and stock operations span repositories without one transaction.

### CS-03 — Floating stock-update promise

A controlled unresolved `updateStock` promise was injected. `OrdersService.create` completed before that promise was released.

Cause: line 89 invokes `this.productsService.updateStock(...)` without `await`.

### CS-04 — Concurrent overselling

Precondition: one product with stock `1`.

Two simultaneous `POST /orders` requests each requested quantity `1`.

Observed on first attempt:

- Request A: 201, 36.6 ms.
- Request B: 201, 36.9 ms.
- Orders: 2.
- Sold quantity: 2.
- Final stock: 0.

Cause: both requests independently read stock 1, pass validation, and write stock 0. There is no row lock, serializable transaction, optimistic version, or atomic conditional decrement.

### CS-11 — Cancellation partial restore

A controlled cancellation restored product 1, then product 2 threw. The first restoration remained and order status was not saved as cancelled.

Cause: stock restoration and order-status update are independent writes without rollback.

## B1 verified corrected order and stock flow

<!-- mermaid:id=verified_order_integrity_flow -->

```mermaid
flowchart LR
  accTitle: Verified corrected order and stock integrity flow
  request[POST order] --> tx[Begin transaction]
  tx --> aggregate[Aggregate quantity by product]
  aggregate --> read[Lock products in stable ID order]
  read --> validate[Validate all stock]
  validate -->|valid| order[Insert order]
  order --> item[Insert items]
  item --> stock[Await stock writes]
  stock --> commit[Commit all changes]
  validate -->|invalid| failure[Return 400]
  failure --> rollback[Rollback with no partial data]
  concurrent[Two concurrent orders] --> read
  read -->|serialized row access| accepted[Exactly one order accepted]
  accepted --> finalStock[Sold 1 and final stock 0]
  cancel[Cancel pending order] --> cancelTx[Lock order and products in transaction]
  cancelTx -->|any write fails| rollback
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class tx,aggregate,read,stock,cancelTx intervention
  class commit,rollback,accepted,finalStock outcome
```

Selected correction:

- `OrdersService.create` now runs all user, order, item, product, total, and stock operations through repositories obtained from one TypeORM transaction manager.
- Requested quantities are aggregated by product ID before validation, so duplicate lines cannot bypass the stock check.
- Product rows are locked with `pessimistic_write` in ascending product-ID order.
- `OrdersService.cancel` locks the order and affected products, restores stock, and changes status inside one transaction.
- The obsolete direct `UsersService` and `ProductsService` dependencies were removed from `OrdersService`; no new architectural layer was introduced.

Implementation points:

- Creation transaction: `src/orders/orders.service.ts:64`.
- Quantity aggregation: `src/orders/orders.service.ts:77`.
- Creation product lock: `src/orders/orders.service.ts:90`.
- Cancellation transaction: `src/orders/orders.service.ts:196`.
- Cancellation product lock: `src/orders/orders.service.ts:228`.

Verified after-state:

| Case                  | Verification                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| CS-02                 | A later-item stock failure returns 400; orders/items remain 0 and the first product remains at stock 5                                            |
| CS-03                 | The create promise remains pending until the transactional stock save resolves                                                                    |
| CS-04                 | Two requests were held behind an external row-lock barrier; after release statuses were 201/400, with one order, one sold item, and final stock 0 |
| CS-04 duplicate lines | Two quantity-1 lines against stock 1 return 400 with no order/item and stock unchanged                                                            |
| CS-11                 | A temporary PostgreSQL check constraint forced the second restoration to fail; both products stayed at stock 1 and the order stayed pending       |
| B1-N01                | A valid two-product order deducted stock, returned total 25, cancelled successfully, and restored both original stock values                      |

Alternatives rejected:

- A process-local mutex would not protect multiple application instances.
- A transaction without row locks would still allow stale concurrent stock reads.
- Serializable isolation or optimistic-version retries could work, but introduce broader retry/version behavior than this multi-item correction requires.
- Independent conditional decrements complicate all-or-nothing behavior across multiple products.

## Reproduced error and termination flows

<!-- mermaid:id=reproduced_failure_paths -->

```mermaid
flowchart LR
  accTitle: Reproduced error and termination paths
  full["Full order request"] --> circular["Circular latestOrder"] --> full500["Generic 500"]
  tree["Category tree request"] --> parent["Traverse unloaded parent"] --> tree500["Generic 500"]
  batch["Mixed product batch"] --> swallow["Discard item error"] --> success["201 success true"]
  payment["Persistent payment failure"] --> retry["1000 attempts and waits"] --> delay["200 seconds virtual"]
  classDef risk fill:#FDECEC,stroke:#C62828,color:#7F1D1D
  classDef symptom fill:#FFF7E6,stroke:#D97706,color:#78350F
  class circular,parent,swallow,retry risk
  class full500,tree500,success,delay symptom
```

### CS-05/CS-06 — Payment retries and nondeterminism

Normal sample: 30 calls against the same order.

- 25 calls completed near 110–135 ms.
- Three calls completed near 326–329 ms.
- Two calls completed near 514–523 ms.
- All 30 eventually returned 201.

Persistent-failure characterization with fake timers:

- `Math.random()` forced every attempt to fail.
- Virtual elapsed time: 200,000 ms.
- Final error: `Payment service unavailable`.

Cause: up to 1,000 attempts, 100 ms inside the payment simulator, and another 100 ms after every caught failure.

Conclusion refinement: randomness reproduced intermittent latency. The normal 30-call sample did not produce terminal intermittent errors because retries masked the simulated failures.

## B3 verified bounded payment flow

<!-- mermaid:id=verified_payment_flow -->

```mermaid
flowchart LR
  accTitle: Verified bounded payment flow
  request[POST order payment] --> load[Load pending order]
  load --> attempt[Payment attempt 1 to 3]
  attempt --> result{Attempt successful}
  result -->|yes| confirm[Confirm order once]
  result -->|no| remaining{Attempts remain}
  remaining -->|yes| delay[Wait 100 ms between attempts]
  delay --> attempt
  remaining -->|no| exhausted[Third failure]
  exhausted -->|no final wait| unavailable[Return HTTP 503 with last error]
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class attempt,delay intervention
  class confirm,unavailable outcome
```

Selected correction:

- Payment processing now allows three total attempts rather than 1,000 retries.
- The fixed 100 ms retry delay runs only when another attempt remains; exhaustion has no final unnecessary delay.
- Unknown thrown values are normalized to `Error` before their message crosses the HTTP boundary.
- Exhaustion throws NestJS `ServiceUnavailableException`, producing HTTP 503 with `Payment service unavailable`.
- A successful attempt still confirms and saves the order exactly once and returns the existing transaction result.

Implementation points:

- Attempt budget and retry delay: `src/orders/orders.service.ts:26`.
- Bounded loop and safe error normalization: `src/orders/orders.service.ts:161`.
- Terminal 503 mapping: `src/orders/orders.service.ts:190`.

Verified after-state:

| Case   | Verification                                                                                                    |
| ------ | --------------------------------------------------------------------------------------------------------------- |
| CS-05  | Persistent failure performs exactly 3 attempts, consumes 500 ms virtual time, never saves, and returns HTTP 503 |
| CS-06  | One simulated transient failure succeeds on attempt 2 after 300 ms virtual time and confirms exactly once       |
| B3-N01 | First-attempt success preserves the transaction result and confirms exactly once                                |

Alternatives rejected:

- Removing retries entirely would make a single transient simulator failure terminal and change observed resilience unnecessarily.
- Keeping a large retry budget with a shorter delay would still leave an excessive and poorly bounded request lifetime.
- Exponential backoff, jitter, circuit breakers, and queues are valid production patterns but exceed this challenge's localized correction scope.

### CS-07 — Misleading batch success

Request: one valid ID and `999999`.

Observed:

- HTTP 201.
- Body: `{"success":true,"processed":1}`.
- Log: `Error processing product` with no ID, cause, or stack.

Cause: the per-item catch suppresses the exception and the method always returns `success: true`.

### CS-08 — Circular full-order response

`GET /orders/1/full` returned generic 500 in 8 ms.

Log evidence: `TypeError: Converting circular structure to JSON`, with `user.latestOrder` closing the cycle.

Cause: the method sets `enriched.user.latestOrder = enriched` and immediately calls `JSON.stringify(enriched)`.

### CS-09 — Category relation traversal

A root category with one valid child was sufficient to reproduce the issue. `GET /categories/1/tree` returned generic 500 in 12 ms.

Log evidence: `Cannot read properties of undefined (reading 'id')` in `buildCategoryTree`.

Cause: the child has `parentId`, but the child's `parent` relation was not loaded by the one-level query. The recursive method follows `category.parent` anyway.

Cycle/depth protection remains a static risk, but a cycle was not needed to reproduce the reported failure.

## B5 verified safe response graphs

### Acyclic full-order response

<!-- mermaid:id=verified_order_details_flow -->

```mermaid
flowchart LR
  accTitle: Verified acyclic order details flow
  request[GET full order] --> load[Load order with forward relations]
  load --> order[Order to user and items]
  order --> products[Items to products and categories]
  products --> return[Return loaded order directly]
  return --> json[Nest serializes HTTP 200 without cycle]
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class load,return intervention
  class json outcome
```

### Safe descendant category tree

<!-- mermaid:id=verified_category_tree_flow -->

```mermaid
flowchart LR
  accTitle: Verified safe category tree flow
  request[GET category tree] --> load[Load flat categories ordered by ID]
  load --> root{Requested root exists}
  root -->|no| missing[Return HTTP 404]
  root -->|yes| index[Build parent to children index]
  index --> visit[Visit descendant]
  visit --> seen{ID already in branch}
  seen -->|yes| cycle[Return HTTP 400 cycle error]
  seen -->|no| node[Emit id name and children]
  node -->|each child| visit
  node -->|branch complete| tree[Return descendant tree HTTP 200]
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class load,index intervention
  class missing,cycle,tree outcome
```

Selected correction:

- `getOrderWithFullDetails` returns the explicitly loaded TypeORM order graph directly. It no longer adds `user.latestOrder` and no longer stringify/parses inside the service.
- `getCategoryTree` loads a flat deterministic category set, validates the requested root, and builds a `parentId → children` adjacency index.
- The tree builder emits only `id`, `name`, and descendant `children`; it does not recursively embed ancestors.
- Each recursion branch carries a copied visited-ID set. A repeated ID terminates with HTTP 400 instead of overflowing or hanging.

Implementation points:

- Acyclic order response: `src/orders/orders.service.ts:251`.
- Flat category load and adjacency index: `src/products/products.service.ts:122`.
- Branch-local cycle detection: `src/products/products.service.ts:144`.

Verified after-state:

| Case   | Verification                                                                                                           |
| ------ | ---------------------------------------------------------------------------------------------------------------------- |
| CS-08  | Full order returns HTTP 200, preserves order/user/items data, has no `latestOrder` back-reference, and JSON serializes |
| CS-09  | Root, child, grandchild, and leaf produce a complete descendant-only tree without touching unloaded parent relations   |
| B5-N02 | An absent category returns `Category #999999 not found` and HTTP 404                                                   |
| B5-N03 | A controlled two-node cycle terminates at the repeated root with `Category cycle detected`                             |
| B5-N04 | PostgreSQL-backed missing and cyclic fixtures return HTTP 404/400 deterministically                                    |

Alternatives rejected:

- Deleting only parent recursion would fix the reproduced crash but still leave deeper descendants unloaded and cycles unguarded.
- Recursive relation loading is depth-specific and cannot represent arbitrary trees safely.
- A recursive SQL CTE could reduce transferred rows, but adds database-specific query complexity beyond this localized challenge correction.

Residual behavior:

- Category tree construction loads all categories before selecting descendants. This is deterministic and simple for the challenge, but remains an O(all categories) scalability consideration.

### CS-10 — Validation boundaries

| Request                        | Observed                                                       |
| ------------------------------ | -------------------------------------------------------------- |
| `GET /orders?userId=abc`       | 500; PostgreSQL integer conversion error for `NaN`             |
| Invalid order status           | 500; PostgreSQL enum error                                     |
| Batch body `{}`                | 400 `Batch processing failed`, hiding the actual invalid shape |
| Order with empty `items`       | 201; pending zero-total order created                          |
| User payload with extra `role` | 201; extra property accepted by global validation boundary     |

Cause: direct parsing and inline body types bypass runtime validation; global `ValidationPipe` enables only transformation.

## B4 verified validation and truthful batch flow

<!-- mermaid:id=verified_validation_flow -->

```mermaid
flowchart LR
  accTitle: Verified validation and truthful batch flow
  request[HTTP request] --> validation[Transform and strict DTO validation]
  validation --> valid{Input valid}
  valid -->|no| badRequest[Return HTTP 400 before service or database]
  valid -->|yes| service[Invoke typed service input]
  service -->|batch endpoint| batch[Process batch IDs sequentially]
  batch --> found{Product found}
  found -->|no| notFound[Return original HTTP 404 and stop]
  found -->|yes and saved| remaining{More IDs}
  remaining -->|yes| batch
  remaining -->|no| success[Return success true with processed count]
  classDef intervention fill:#E8F5E9,stroke:#2E7D32,color:#14532D
  classDef outcome fill:#E8F1FB,stroke:#1565C0,color:#173B65
  class validation intervention
  class badRequest,notFound,success outcome
```

Selected correction:

- The global `ValidationPipe` now transforms input, rejects properties without decorators, and forbids unknown properties instead of silently stripping them.
- Query `userId`, status updates, and product batches now use runtime DTO classes rather than string parsing or inline TypeScript-only types.
- Order and batch identifiers must be positive integers; order items and batch IDs must be non-empty arrays.
- Batch processing no longer catches and discards per-product errors. The original `NotFoundException` propagates, and success is returned only after every ID completes.

Implementation points:

- Strict global boundary: `src/main.ts:7`.
- Order integer and non-empty constraints: `src/orders/dto/create-order.dto.ts:10`.
- Query and status DTO boundaries: `src/orders/orders.controller.ts:11` and `src/orders/orders.controller.ts:39`.
- Batch DTO boundary: `src/products/products.controller.ts:30`.
- Truthful fail-fast batch loop: `src/products/products.service.ts:171`.

Verified after-state:

| Case   | Verification                                                                                                                        |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| CS-07  | Valid plus missing product IDs return HTTP 404 with `Product #999999 not found`; no success body is emitted                         |
| CS-10  | Invalid query/status, empty items, missing/empty/decimal batch IDs, decimal order IDs, and extra properties return HTTP 400         |
| B4-N01 | Valid numeric query, valid enum status, and valid batch preserve their existing array/order/`{ success, processed }` response forms |

Alternatives rejected:

- TypeScript inline body types provide no runtime validation and cannot protect the service/database boundary.
- Adding only `ParseIntPipe` to `userId` would leave invalid enums, arrays, nested values, and extra properties unresolved.
- Returning `success: false` after continuing the batch would still obscure which write failed and retain misleading partial-completion semantics.

Residual behavior:

- Batch processing remains sequential and non-transactional. IDs completed before a later failure stay processed; B4 guarantees truthful failure reporting, not all-or-nothing batch semantics.

## CS-12 — Batch performance measurement

| IDs | Duration | Result        |
| --: | -------: | ------------- |
|  10 |    53 ms | processed 10  |
| 100 |   356 ms | processed 100 |
| 500 |  1.555 s | processed 500 |

The observed slope is consistent with sequential per-ID database read/write operations. This is a scalability risk. The tested range did not reproduce a request that never completes, so it is not yet classified as the confirmed cause of that severe symptom.

## Characterization suite

Command:

```bash
node node_modules/jest/bin/jest.js \
  --config test/jest-characterization.json \
  --runInBand --no-cache --detectOpenHandles --forceExit
```

Result against baseline:

```text
Test Suites: 3 failed, 3 total
Tests:       11 failed, 11 total
```

Every failure corresponds to an expected incorrect baseline behavior:

- Products: CS-01, CS-07, CS-09.
- Orders: CS-03, CS-04, CS-05, CS-08, CS-11.
- API/infrastructure: CS-02, CS-10, CS-13.

The suite is intentionally isolated from the repository's default unit and e2e test commands until fixes are implemented.

## Post-B1 characterization result

The complete suite after B1 reports:

```text
Test Suites: 3 failed, 3 total
Tests:       7 failed, 8 passed, 15 total
```

All B1 cases pass. The seven remaining failures are intentionally unchanged:

- B2: CS-01 and CS-13.
- B3: CS-05.
- B4: CS-07 and CS-10.
- B5: CS-08 and CS-09.

Additional B1 verification:

| Check                                    | Result                                                                                             |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------- |
| B1 unit characterizations                | Passed: CS-03, CS-04, CS-11                                                                        |
| B1 PostgreSQL/HTTP integration           | Passed: CS-02, CS-04, CS-11, duplicate-line edge, B1-N01 normal flow                               |
| Nest build                               | Passed                                                                                             |
| TypeScript `tsc --noEmit`                | Passed                                                                                             |
| Existing unit suite                      | Passed: 1 suite, 1 test                                                                            |
| Existing e2e suite                       | Passed: 1 suite, 1 test                                                                            |
| ESLint — modified characterization tests | Passed                                                                                             |
| Prettier — B1 files                      | Passed                                                                                             |
| ESLint — modified service                | Baseline formatting plus pre-existing B3/B5 findings remain; no B1-specific finding was introduced |

## Post-B2 characterization result

The complete suite after B2 reports:

```text
Test Suites: 3 failed, 3 total
Tests:       5 failed, 14 passed, 19 total
```

All B1 and B2 cases pass. The five remaining failures are intentionally unchanged:

- B3: CS-05.
- B4: CS-07 and CS-10.
- B5: CS-08 and CS-09.

Additional B2 verification:

| Check                                | Result                                                                                        |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| B2 unit regressions                  | Passed: CS-01, B2-N01 normalization, create invalidation, B2-N02 removal invalidation         |
| B2 Redis/HTTP integration            | Passed: CS-01 and CS-13 with DB isolation, key identity, mutation invalidation, TTL, shutdown |
| Nest build                           | Passed                                                                                        |
| TypeScript `tsc --noEmit`            | Passed                                                                                        |
| Existing unit suite                  | Passed: 1 suite, 1 test                                                                       |
| Existing e2e suite                   | Passed: 1 suite, 1 test; its baseline test file still leaves an open-handle warning           |
| Targeted B2 open-handle verification | Passed with `--detectOpenHandles`, without `--forceExit`                                      |
| Global ESLint/Prettier cleanup       | Deferred by user decision until all correction blocks complete                                |

## Post-B3 characterization result

The complete suite after B3 reports:

```text
Test Suites: 3 failed, 3 total
Tests:       4 failed, 18 passed, 22 total
```

All B1, B2, and B3 cases pass. The four remaining failures are intentionally unchanged:

- B4: CS-07 and CS-10.
- B5: CS-08 and CS-09.

Additional B3 verification:

| Check                              | Result                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| B3 unit regressions                | Passed: CS-05 persistent failure, CS-06 later success, B3-N01 first-attempt success     |
| B3 HTTP integration                | Passed: exhaustion returns 503 and the payment-service message after exactly 3 attempts |
| Nest build                         | Passed                                                                                  |
| TypeScript `tsc --noEmit`          | Passed                                                                                  |
| Existing unit suite                | Passed: 1 suite, 1 test                                                                 |
| Existing e2e suite                 | Passed: 1 suite, 1 test; its baseline test file still leaves an open-handle warning     |
| ESLint — modified B3 tests         | Passed                                                                                  |
| Global service lint/format cleanup | Deferred by user decision until all correction blocks complete                          |

## Post-B4 characterization result

The complete suite after B4 reports:

```text
Test Suites: 2 failed, 1 passed, 3 total
Tests:       2 failed, 25 passed, 27 total
```

All B1 through B4 cases pass. The only remaining failures are intentionally unchanged B5 cases:

- CS-08: circular full-order response.
- CS-09: unsafe category traversal.

Additional B4 verification:

| Check                               | Result                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- |
| B4 unit regression                  | Passed: CS-07 propagates the original failed-item error                                                  |
| B4 HTTP integration                 | Passed: 5 invalid/error boundary scenarios plus B4-N01 valid compatibility flow                          |
| Nest build                          | Passed                                                                                                   |
| TypeScript `tsc --noEmit`           | Passed                                                                                                   |
| Existing unit suite                 | Passed: 1 suite, 1 test                                                                                  |
| Existing e2e suite                  | Passed: 1 suite, 1 test; its baseline test file still leaves an open-handle warning                      |
| ESLint — DTOs and modified B4 tests | Passed after the localized test-format adjustment                                                        |
| Global service/controller lint      | Deferred; remaining findings are historical formatting/B5 typing plus the baseline `bootstrap()` warning |

## Post-B5 characterization result

The complete characterization suite after B5 is fully green:

```text
Test Suites: 3 passed, 3 total
Tests:       33 passed, 33 total
```

Every required B1–B5 case is regression-verified.

Additional B5 verification:

| Check                       | Result                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| B5 unit regressions         | Passed: CS-08, CS-09, deep tree, leaf, missing category, and deterministic cycle protection |
| B5 HTTP integration         | Passed: acyclic full order, deep/leaf category trees, and missing/cyclic termination        |
| Full characterization suite | Passed: 3 suites, 33 tests, with `--detectOpenHandles` and without `--forceExit`            |
| Nest build                  | Passed                                                                                      |
| TypeScript `tsc --noEmit`   | Passed                                                                                      |
| Existing unit suite         | Passed: 1 suite, 1 test                                                                     |
| Existing e2e suite          | Passed: 1 suite, 1 test with `--detectOpenHandles`                                          |
| ESLint — modified B5 tests  | Passed after the localized test-format adjustment                                           |
| Service lint debt           | Cleared during the explicitly authorized final lint/format phase                            |

## Final delivery gate

The final gate was executed after all five correction blocks and the authorized non-functional cleanup.

| Check                              | Final result                                                             |
| ---------------------------------- | ------------------------------------------------------------------------ |
| Nest build                         | Passed                                                                   |
| TypeScript `tsc --noEmit`          | Passed                                                                   |
| Non-mutating ESLint, `src/` + test | Passed with zero errors and zero warnings                                |
| Prettier check, `src/` + test      | Passed                                                                   |
| Characterization suite             | Passed: 3 suites, 33 tests, `--detectOpenHandles`, no `--forceExit`      |
| Existing unit suite                | Passed: 1 suite, 1 test, `--detectOpenHandles`                           |
| Existing e2e suite                 | Passed: 1 suite, 1 test, `--detectOpenHandles`                           |
| Mermaid static validation          | Passed for all diagrams in the analysis and correction plan              |
| Runtime infrastructure             | PostgreSQL 17.4 and Redis 7 were healthy during integration verification |

The expected PostgreSQL constraint error logged during CS-11 is test instrumentation: it deliberately forces a midway cancellation failure and verifies complete transactional rollback.

## Reproduction-phase verification — baseline snapshot

| Check                                              | Result                                                               |
| -------------------------------------------------- | -------------------------------------------------------------------- |
| Nest build                                         | Passed                                                               |
| TypeScript `tsc --noEmit`                          | Passed                                                               |
| Existing unit suite                                | Passed: 1 suite, 1 test                                              |
| Existing e2e suite                                 | Passed: 1 suite, 1 test                                              |
| Characterization suite                             | Expected failure: 3 suites, 11 tests, all tied to documented defects |
| ESLint — new characterization tests                | Passed                                                               |
| Prettier check — new characterization tests/config | Passed                                                               |
| ESLint — existing `src/` baseline                  | Failed: 67 problems, comprising 65 errors and 2 warnings             |
| Tracked production files under `src/` changed      | None                                                                 |

The existing source lint failure is baseline evidence, not a regression introduced by this phase. It includes 52 auto-fixable formatting errors and 15 non-format findings. Running the repository's mutating `pnpm run lint` was intentionally avoided because production cleanup is outside this reproduction-only scope.

## Reproduction gate assessment

| Gate requirement                             | Result                                             |
| -------------------------------------------- | -------------------------------------------------- |
| P0/P1 candidates reproduced or rejected      | Met                                                |
| Confirmed causes linked to evidence          | Met                                                |
| Deterministic failing characterization tests | Met: 11                                            |
| Production code unchanged                    | Met                                                |
| Public API unchanged                         | Met                                                |
| Correction diagrams                          | Verified diagrams added for every B1–B5 correction |
| Interactive HTML report                      | Deferred until correction phase                    |

## Correction-phase priority

1. Completed and regression-verified: order creation/cancellation and stock changes are atomic and concurrency safe.
2. Completed and regression-verified: Redis is the active backend with query identity, TTL, invalidation, and clean shutdown.
3. Completed and regression-verified: payment terminates after three attempts with deterministic success/error semantics.
4. Completed and regression-verified: invalid input stops at strict DTO boundaries and batch errors remain truthful.
5. Completed and regression-verified: order details are acyclic and category traversal is complete and cycle-safe.
6. Completed: final lint/format cleanup, delivery gate, verified diagrams, and self-contained HTML report.
