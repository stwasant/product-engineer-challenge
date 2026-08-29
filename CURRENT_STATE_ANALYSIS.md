# Current State Analysis

## Document purpose

This document captures the repository as it exists before any production-code change, dependency installation, container startup, or runtime reproduction. It is a static baseline for the investigation requested in [`INSTRUCTIONS.md`](./INSTRUCTIONS.md).

It intentionally does not prescribe final fixes. Improvement directions are recorded only to define what must be investigated and verified without redesigning the application.

## Baseline

| Item | Current value |
| --- | --- |
| Repository | `product-engineer-challenge` |
| Branch | `main` tracking `origin/main` |
| Baseline commit | `4fd0bbf6ab53b83e96867454dd17e1005c9b46f3` |
| Baseline short commit | `4fd0bbf` (`Initial import: add orders DTO`) |
| Tracked files | 36 |
| TypeScript files | 23 |
| Test files | 2 |
| Runtime verification | Not performed yet |
| Dependencies installed | Not by this investigation |
| Containers started | Not by this investigation |
| Production code changed | No |

The working tree was clean when this baseline was recorded.

## Challenge objective and priorities

The challenge describes five user-visible symptom families:

1. Requests that are extremely slow or never complete.
2. Intermittent errors in specific flows.
3. Inconsistent or missing data.
4. Cache behavior that does not match expectations.
5. Vague or misleading failure messages.

The required priority order is:

1. Reproduce each symptom where possible.
2. Capture observable evidence and identify the root cause.
3. Add a deterministic failing characterization test.
4. Apply the smallest correction that addresses the root cause.
5. Re-run the unchanged test as a regression test.
6. Verify normal behavior and document the result.

The challenge explicitly excludes new features and system redesign. Architecture cleanup, broad security hardening, migrations to other technologies, and unrelated refactors are not part of the implementation scope.

## Service objective

The repository implements an e-commerce HTTP API with three functional domains:

- Users: create, list, retrieve, and delete users.
- Products and categories: manage products, search products, process product batches, and navigate category hierarchies.
- Orders: create orders, manage stock, process simulated payments, change status, cancel orders, and retrieve order details.

PostgreSQL is the system of record. Redis is used by selected user and product read paths. Payment processing is simulated in process and is not an external deployed service.

## Technology baseline

| Area | Technology | Current role |
| --- | --- | --- |
| Language | TypeScript | Application and test code |
| Framework | NestJS 11 | HTTP API, modules, controllers, dependency injection |
| HTTP adapter | Express through `@nestjs/platform-express` | Request handling |
| ORM | TypeORM 0.3 | Entity mapping and repository access |
| Database | PostgreSQL 17.4 Alpine image | Persistent relational data |
| Cache | Redis 7 Alpine image | User and product-search cache |
| Validation | `class-validator` and `class-transformer` | DTO validation and transformation |
| Package manager | pnpm | Dependency and script management |
| Unit/integration test runner | Jest / ts-jest | Existing test framework |
| HTTP testing | Supertest | Existing e2e test client |
| Local infrastructure | Docker Compose | PostgreSQL and Redis only |

The lockfile currently resolves NestJS core packages to `11.1.12`, TypeORM to `0.3.28`, and ioredis to `5.9.2`. No dependency vulnerability audit has been performed as part of this baseline.

## Actual architecture

Despite the “multi-service” and “microservice” wording in the existing Markdown files, the source represents a modular monolith:

- One NestJS application bootstrap.
- One HTTP process.
- Domain-oriented NestJS modules.
- Direct service-to-service calls inside the same process.
- Shared PostgreSQL and Redis configuration.
- No message broker, microservice transport, service discovery, or independently deployable application services.

The dominant implementation pattern is NestJS's layered modular structure:

```text
Controller -> Domain Service -> TypeORM Repository -> PostgreSQL
                         \----> Cache Manager -> Redis
```

`OrdersService` also calls `UsersService` and `ProductsService` directly. This creates explicit domain coupling but remains consistent with the current modular-monolith strategy.

## Current runtime architecture diagram

<!-- mermaid:id=current_architecture -->
```mermaid
flowchart LR
  accTitle: Current runtime architecture
  accDescr: A client calls NestJS controllers, which delegate to domain services. Services use TypeORM repositories backed by PostgreSQL. Users and products also use Redis, while orders invoke an in-process payment simulator.
  client["API client"]
  class client external
  controllers["NestJS controllers"]
  class controllers application
  users["UsersService"]
  class users application
  products["ProductsService"]
  class products application
  orders["OrdersService"]
  class orders application
  repositories["TypeORM repositories"]
  class repositories persistence
  postgres["PostgreSQL"]
  class postgres store
  redis["Redis cache"]
  class redis store
  payment["In-process payment simulator"]
  class payment external
  client -->|HTTP| controllers
  controllers -->|users| users
  controllers -->|products and categories| products
  controllers -->|orders| orders
  orders -->|lookup user| users
  orders -->|lookup and update stock| products
  users -->|repository calls| repositories
  products -->|repository calls| repositories
  orders -->|repository calls| repositories
  repositories -->|SQL| postgres
  users -->|read and invalidate| redis
  products -->|search cache| redis
  orders -->|process payment| payment
  classDef external fill:#E8F1FF,stroke:#2563EB,color:#172554
  classDef application fill:#F8FAFC,stroke:#475569,color:#0F172A
  classDef persistence fill:#F3E8FF,stroke:#7E22CE,color:#3B0764
  classDef store fill:#ECFDF5,stroke:#059669,color:#064E3B
```

## Repository structure

```text
.
├── README.md
├── INSTRUCTIONS.md
├── compose.yaml
├── package.json
├── pnpm-lock.yaml
├── nest-cli.json
├── tsconfig.json
├── tsconfig.build.json
├── eslint.config.mjs
├── .env.sample
├── src
│   ├── main.ts
│   ├── app.module.ts
│   ├── app.controller.ts
│   ├── app.service.ts
│   ├── app.controller.spec.ts
│   ├── users
│   │   ├── dto
│   │   ├── user.entity.ts
│   │   ├── users.controller.ts
│   │   ├── users.service.ts
│   │   └── users.module.ts
│   ├── products
│   │   ├── dto
│   │   ├── category.entity.ts
│   │   ├── product.entity.ts
│   │   ├── products.controller.ts
│   │   ├── products.service.ts
│   │   └── products.module.ts
│   └── orders
│       ├── dto
│       ├── order.entity.ts
│       ├── order-item.entity.ts
│       ├── orders.controller.ts
│       ├── orders.service.ts
│       └── orders.module.ts
└── test
    ├── app.e2e-spec.ts
    └── jest-e2e.json
```

The structure is small, conventional, and sufficient for the requested fixes. There is no evidence that moving files, adding architectural layers, or splitting services would improve the challenge outcome.

## Domain and data relationships

- A user has many orders.
- An order belongs to one user and has many order items.
- An order item belongs to one order and references one product.
- A product belongs to an optional category and can appear in many order items.
- A category can reference a parent and contain children.

Several relations are eager, including `Order.user`, `Order.items`, `OrderItem.product`, and `Product.category`. Repository calls often also request the same relations explicitly. This can increase query and serialization cost, but it must be measured before treating it as a reported performance root cause.

## Current request-flow summary

### Users

User reads follow cache-aside behavior:

1. Check Redis.
2. Return a cached value when present.
3. Otherwise query PostgreSQL.
4. Store the result for 60 seconds.

Create and delete operations invalidate relevant user keys. There is no user-update endpoint.

### Product search

Product search loads every product from PostgreSQL, filters in application memory, and stores the result in Redis. Every query shares the same `product-search` key. Product create, delete, and stock changes do not invalidate that search key.

### Order creation

Order creation currently performs multiple independent writes:

1. Resolve the user.
2. Insert the pending order.
3. For each requested item, resolve the product.
4. Validate stock.
5. Insert the order item.
6. Start a stock update without awaiting it.
7. Save the calculated order total.
8. Read the complete order again.

These operations do not share a database transaction or concurrency control boundary.

### Payment

The in-process payment simulator waits 100 ms and fails randomly 10% of the time. `OrdersService` allows up to 1,000 attempts and adds another 100 ms wait after each failure. A persistent failure condition can therefore occupy a request for a very long time.

### Batch processing

Products are processed one by one. Per-product errors are caught, reduced to a generic console message, and not returned to the caller. The method still returns `success: true` with only a processed count.

### Category tree

The tree builder recursively walks both parent and child relations. It has no visited-node set, cycle detection, or maximum depth. The initial query loads only one relation level, so deeper traversal may also encounter incomplete relation objects.

## Current failure-hotspot diagram

Red nodes are implementation risks established by static evidence. Amber nodes are the symptoms they may explain. Runtime reproduction is still required before final root-cause confirmation.

<!-- mermaid:id=current_failure_hotspots -->
```mermaid
flowchart LR
  accTitle: Current high-confidence failure hotspots
  accDescr: Six request paths lead to risky implementation points: static search cache key, non-transactional order creation with an unawaited stock update, one thousand payment retries, recursive category traversal without protection, swallowed batch errors, and circular order serialization.
  requests["Reported request flows"]
  class requests neutral
  search["GET products search"]
  class search path
  create_order["POST orders"]
  class create_order path
  pay["POST orders id pay"]
  class pay path
  tree["GET categories id tree"]
  class tree path
  batch["POST products batch"]
  class batch path
  full_order["GET orders id full"]
  class full_order path
  static_key["One cache key for every query"]
  class static_key risk
  partial_write["Writes span repositories without a transaction"]
  class partial_write risk
  floating_stock["Stock update promise is not awaited"]
  class floating_stock risk
  retry_loop["Up to 1000 retries and waits"]
  class retry_loop risk
  recursive_tree["Recursive traversal without cycle or depth guard"]
  class recursive_tree risk
  swallowed["Per-item errors are swallowed"]
  class swallowed risk
  circular["Circular object is JSON serialized"]
  class circular risk
  cache_symptom["Unexpected or stale cache results"]
  class cache_symptom symptom
  data_symptom["Partial or inconsistent data"]
  class data_symptom symptom
  slow_symptom["Very slow or non-completing request"]
  class slow_symptom symptom
  error_symptom["Intermittent or vague error"]
  class error_symptom symptom
  requests --> search
  requests --> create_order
  requests --> pay
  requests --> tree
  requests --> batch
  requests --> full_order
  search --> static_key
  static_key --> cache_symptom
  create_order --> partial_write
  create_order --> floating_stock
  partial_write --> data_symptom
  floating_stock --> data_symptom
  pay --> retry_loop
  retry_loop --> slow_symptom
  tree --> recursive_tree
  recursive_tree --> slow_symptom
  recursive_tree --> error_symptom
  batch --> swallowed
  swallowed --> error_symptom
  full_order --> circular
  circular --> error_symptom
  classDef neutral fill:#F8FAFC,stroke:#475569,color:#0F172A
  classDef path fill:#E8F1FF,stroke:#2563EB,color:#172554
  classDef risk fill:#FDECEC,stroke:#C62828,color:#7F1D1D
  classDef symptom fill:#FFF7E6,stroke:#D97706,color:#78350F
```

## Findings matrix

The confidence column describes confidence in the static code observation, not proof that the exact production symptom has already been reproduced.

| ID | Priority | Symptom mapping | Static finding | Confidence | Runtime confirmation needed |
| --- | --- | --- | --- | --- | --- |
| CS-01 | P0 | Cache mismatch | Every product-search query uses `product-search`; product mutations do not invalidate it | High | Search A then B within TTL; mutate and search again |
| CS-02 | P0 | Inconsistent or missing data | Order, items, total, and stock are written without a shared transaction | High | Force failure after at least one successful write and inspect all tables |
| CS-03 | P0 | Inconsistent data / intermittent errors | `updateStock(...)` is called without `await` | High | Observe response timing, rejected promises, and final stock |
| CS-04 | P0 | Inconsistent stock | Stock follows read-modify-write with no lock or atomic conditional update | High | Run synchronized concurrent orders against limited stock |
| CS-05 | P0 | Slow or non-completing request | Payment can retry up to 1,000 times with waits | High | Force persistent payment failure with deterministic test control |
| CS-06 | P0 | Intermittent errors | Payment behavior depends on `Math.random()` | High | Repeat requests and create deterministic characterization test |
| CS-07 | P0 | Vague or misleading errors | Batch item failures are swallowed while response remains `success: true` | High | Submit a mixed valid/invalid batch |
| CS-08 | P0 | Intermittent/vague error | Full-order response creates a circular reference before `JSON.stringify` | High | Query full details for an existing order |
| CS-09 | P1 | Slow/non-completing or intermittent | Category recursion has no cycle/depth guard and may traverse unloaded relation levels | Medium-high | Test nested, malformed, and cyclic category data |
| CS-10 | P1 | Vague errors / invalid behavior | `userId`, order status, search query, and batch body are not represented by fully validated DTOs/pipes | High | Send malformed values and record status/body |
| CS-11 | P1 | Data inconsistency | Cancellation restores products one by one and changes order status separately, without a transaction | High | Force a restore failure partway through cancellation |
| CS-12 | P2 | Slow requests | Lists and batch inputs are unbounded; batch processing is sequential | High | Measure representative and large input sizes before scoping a fix |
| CS-13 | P2 | Configuration mismatch | `.env.sample` and README expose `REDIS_DB=1`; application configuration hardcodes database `0` | High | Confirm active Redis database at runtime |
| CS-14 | P2 | Operational/data risk | TypeORM uses `synchronize: true` | High | Record startup/schema behavior; avoid broad migration work unless directly relevant |
| CS-15 | P2 | Test hangs / incomplete verification | Existing e2e test initializes the full app but does not close it; domain flows are untested | High | Run in an isolated environment with a strict timeout |

## Detailed weaknesses and improvement directions

### 1. Cache correctness

Evidence:

- `src/products/products.service.ts` uses the literal `product-search` key for every query.
- Search results are cached for 60 seconds.
- Product creation, deletion, and stock updates do not delete search-cache entries.
- `REDIS_DB` is documented and present in `.env.sample`, but `AppModule` hardcodes `db: 0`.

Expected investigation direction:

- Prove query-key collision and stale-result behavior independently.
- Define cache identity and invalidation behavior from existing endpoint semantics.
- Avoid introducing a new caching architecture.

### 2. Order atomicity and stock correctness

Evidence:

- The pending order is persisted before all items are validated.
- Every item is persisted independently.
- Stock updates happen through a separate service/repository path.
- The stock-update promise is not awaited.
- There is no transaction, row lock, optimistic version, or atomic stock predicate.
- Cancellation has the same multi-write atomicity problem.

Expected investigation direction:

- Reproduce partial persistence and concurrent overselling separately.
- Capture database state before and after each failure.
- Preserve the current order API and domain structure.

### 3. Payment latency and nondeterminism

Evidence:

- Payment failure is random.
- The retry limit is 1,000.
- Every simulated attempt waits 100 ms.
- Every failed attempt adds another 100 ms wait.
- The final raw error is propagated after exhaustion.

Expected investigation direction:

- Use deterministic test control rather than waiting for a rare random sequence.
- Record attempt count, elapsed time, resulting order state, and error response.
- Keep payment simulation in scope; do not introduce a real payment provider.

### 4. Error transparency

Evidence:

- Batch processing logs only `Error processing product`.
- Per-item exceptions are swallowed.
- The method returns `success: true` even when not all IDs are processed.
- Raw payment errors can escape as generic server failures.

Expected investigation direction:

- Establish the intended API behavior from the challenge's existing semantics.
- Make errors actionable without designing a new global error platform.

### 5. Category traversal

Evidence:

- Parent and children are traversed recursively.
- No cycle or visited-node check exists.
- No maximum traversal depth exists.
- Only one relation level is explicitly loaded by `findCategory`.

Expected investigation direction:

- Separate failures caused by incomplete relation loading from true cyclic recursion.
- Reproduce with controlled fixtures before selecting a correction.

### 6. Serialization

Evidence:

- `getOrderWithFullDetails` assigns the enriched order to `enriched.user.latestOrder`.
- This produces `order -> user -> latestOrder -> order`.
- The method immediately applies `JSON.stringify` to that graph.

Expected investigation direction:

- Reproduce the endpoint failure for a valid order.
- Preserve the intended response information without redesigning all response models.

### 7. Validation boundaries

Evidence:

- Global validation enables `transform` only; it does not enable `whitelist` or `forbidNonWhitelisted`.
- `userId` query parsing uses `parseInt` directly.
- Order status is accepted directly from the request body without enum validation.
- The batch body uses an inline TypeScript type, which provides no runtime validation metadata.
- `CreateOrderDto.items` can be an empty array.

Expected investigation direction:

- Reproduce actual status codes and response messages for malformed requests.
- Add only validation needed to make existing endpoints behave correctly.

## Existing strengths

- Clear domain-based module organization.
- Conventional NestJS controllers, providers, and dependency injection.
- DTO validation exists for the main create operations.
- Repository access is concentrated in services.
- Entities express domain relationships explicitly.
- Cache invalidation exists for current user create/delete paths.
- Health checks exist for PostgreSQL and Redis containers.
- A lockfile is committed for reproducible dependency resolution.
- The repository is small enough to fix incrementally without redesign.

## Test and observability baseline

The current automated suite does not cover the challenge symptoms:

- The only unit test verifies `Hello World!`.
- The only e2e test verifies `GET /`.
- The e2e test imports `AppModule`, so it requires reachable PostgreSQL and Redis.
- The e2e test does not close the Nest application.
- There are no domain service tests.
- There are no transaction, cache, payment, concurrency, validation, or error-response tests.
- There is no structured application logging or request correlation.
- Batch processing uses a generic `console.log` and discards error context.

Characterization tests must be added only after each reproduction scenario is specified. Before a production fix, those tests should fail for the expected reason. After the fix, the same tests become regression protection.

## Configuration and documentation gaps

1. The README describes a “multi-service” application; the source is a modular monolith.
2. `INSTRUCTIONS.md` calls it a microservice; no Nest microservice transport is configured.
3. `compose.yaml` starts only PostgreSQL and Redis. It does not containerize the NestJS API.
4. The README uses `docker-compose`; current Docker installations commonly expose `docker compose`. The available local command must be verified rather than assumed.
5. README and `.env.sample` declare Redis database `1`; application code uses database `0`.
6. The lint script includes `--fix`, so it is not a read-only verification command.
7. `synchronize: true` couples application startup to automatic schema mutation.

These discrepancies should be captured during runtime setup. They should not be broadly rewritten before the reproduction baseline exists.

## Points of improvement that remain inside the challenge strategy

The following are valid improvement targets only when linked to a reproduced symptom:

- Deterministic cache keys and appropriate invalidation.
- Atomic order and cancellation writes.
- Concurrency-safe stock handling.
- Awaited asynchronous operations.
- Bounded, observable retry behavior.
- Deterministic tests for nondeterministic dependencies.
- Explicit error outcomes instead of swallowed exceptions.
- Safe category traversal.
- Non-circular response serialization.
- Request validation for existing endpoints.
- Focused domain and e2e regression coverage.
- Minimal diagnostic logging needed to identify a failing flow.

## Explicitly out of scope unless new evidence makes it necessary

- Splitting the application into microservices.
- Introducing queues, event buses, CQRS, or a new repository abstraction.
- Replacing NestJS, TypeORM, PostgreSQL, or Redis.
- Adding authentication or authorization as a new feature.
- Designing new API resources or changing endpoint contracts unnecessarily.
- General performance optimization without a measured symptom.
- Broad dependency upgrades unrelated to a reproduced issue.
- A complete migration framework or production deployment redesign.
- Formatting or refactoring unrelated files.

## Next phase: controlled runtime reproduction

The next phase should not begin with fixes. It should establish an isolated and repeatable environment:

1. Verify local Node.js, pnpm, Docker, and Compose availability.
2. Inspect Docker state and host-port conflicts without changing anything.
3. Decide whether to preserve the supplied host-app/container-infrastructure setup or add a test-only container approach. The supplied setup should be attempted first.
4. Install locked dependencies only after explicit authorization.
5. Start PostgreSQL and Redis without deleting unrelated volumes or containers.
6. Start the NestJS application with explicit environment values.
7. Capture startup logs, health checks, schema state, and Redis database selection.
8. Seed deterministic data through existing endpoints where possible.
9. Reproduce one issue at a time using a case ID.
10. Record request, response, duration, logs, database state, cache state, and frequency.
11. Convert each confirmed reproduction into a failing characterization test.
12. Do not edit production code until the corresponding evidence is complete.

Each reproduction should produce a traceability record:

```text
Case ID
Reported symptom
Hypothesis
Preconditions
Input/request
Observed output
Expected output
Elapsed time
Application logs
PostgreSQL before/after
Redis before/after
Reproduction frequency
Affected source path and lines
Characterization test
Root-cause status
```

## Baseline conclusion

The existing modular architecture is adequate for the challenge and should be preserved. Static inspection identifies several direct implementation weaknesses that plausibly explain every symptom family in `INSTRUCTIONS.md`, with the highest priority around order atomicity and stock, cache identity, payment retries, swallowed errors, and circular serialization.

These are not yet presented as completed runtime diagnoses. The correct next action is controlled reproduction and evidence capture against the unchanged baseline.

