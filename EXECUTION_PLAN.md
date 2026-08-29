# Controlled Reproduction Execution Plan

## Objective

Reproduce or reject the candidate issues documented in [`CURRENT_STATE_ANALYSIS.md`](./CURRENT_STATE_ANALYSIS.md), capture traceable evidence, and add deterministic characterization tests that fail against baseline commit `4fd0bbf6ab53b83e96867454dd17e1005c9b46f3`.

This phase does not modify production code, public API contracts, entities, DTOs, or dependency declarations.

## Environment

- Node.js: `22.18.0`
- pnpm: `10.15.1`
- Docker: `29.7.2`
- Docker Compose: `5.4.0`
- PostgreSQL and Redis: supplied `compose.yaml`
- NestJS API: host process, as supplied by the repository

Docker ports `5432` and `6379` and API port `3000` must be inspected before startup. Unrelated local services must not be stopped. Docker volumes must not be deleted.

## Execution stages

1. Start Docker Desktop and verify the daemon, context, ports, containers, and volumes.
2. Install the locked dependency graph with `pnpm install --frozen-lockfile`.
3. Create ignored `.env` from `.env.sample` without correcting discrepancies.
4. Start PostgreSQL and Redis and wait for healthy status.
5. Start NestJS on the host and capture startup logs, schema state, Redis databases, and `GET /`.
6. Reproduce Wave A: CS-08, CS-01/13, CS-07, CS-09, and CS-10.
7. Reproduce Wave B: CS-02, CS-03, CS-04, and CS-11.
8. Reproduce Wave C: CS-05/06 and CS-12.
9. Record all results in [`ROOT_CAUSE_ANALYSIS.md`](./ROOT_CAUSE_ANALYSIS.md).
10. Add isolated characterization tests with stable case IDs.
11. Verify build, non-mutating lint, existing suites, and characterization results.
12. Stop only processes and containers started by this investigation; preserve data unless cleanup is explicitly authorized.

## Traceability requirements

Every case records the symptom, hypothesis, fixture, exact request, expected and observed result, HTTP status, elapsed time, logs, PostgreSQL/Redis state, frequency, source locations, test location, root-cause status, and residual uncertainty.

## Reproduction order

### Wave A — Deterministic visible failures

- CS-08: circular full-order serialization.
- CS-01/13: search-cache identity, invalidation, and Redis DB mismatch.
- CS-07: swallowed batch errors and misleading success.
- CS-09: category-tree relation traversal and recursion.
- CS-10: request-validation boundaries.

### Wave B — Data integrity

- CS-02: partial order persistence.
- CS-03: unawaited stock update.
- CS-04: concurrent stock overselling.
- CS-11: partial cancellation.

### Wave C — Termination and performance

- CS-05/06: payment retries, timing, and nondeterminism.
- CS-12: sequential unbounded batch behavior.

## Characterization-test policy

- HTTP/database/cache behavior uses integration or e2e tests.
- Randomness, forced failures, promises, and synchronization use deterministic unit tests.
- Fake timers replace long real-time retry waits.
- Concurrency tests use a synchronization barrier where external timing is insufficient.
- Tests must fail against the original implementation for the expected reason.
- Characterization tests remain separate from the existing default suites until fixes are implemented.

## Exit gate

This phase is complete when every P0/P1 candidate is reproduced or rejected with evidence, every confirmed root cause has a deterministic failing test, no production code was changed, and documentation links symptom to evidence, source, and test.

