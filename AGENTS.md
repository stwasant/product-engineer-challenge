# Agent Working Agreement

## Purpose

This file defines how agents and contributors must investigate and modify this repository during the Product Engineer Challenge.

The objective is not to modernize or redesign the application. The objective is to reproduce the reported symptoms, identify their root causes, apply minimal corrections, and prove the resulting behavior with traceable evidence and regression tests.

## Required references

Read these files before investigating or modifying the repository:

1. [`INSTRUCTIONS.md`](./INSTRUCTIONS.md) — authoritative challenge scope and reported symptoms.
2. [`CURRENT_STATE_ANALYSIS.md`](./CURRENT_STATE_ANALYSIS.md) — static baseline, architecture, candidate failure paths, priorities, and reproduction strategy.
3. [`EXECUTION_PLAN.md`](./EXECUTION_PLAN.md) — controlled runtime, reproduction order, traceability requirements, and exit gate.
4. [`ROOT_CAUSE_ANALYSIS.md`](./ROOT_CAUSE_ANALYSIS.md) — reproduced behavior, evidence, confirmed root causes, and characterization tests.
5. [`CORRECTION_PLAN.md`](./CORRECTION_PLAN.md) — ordered minimal corrections, implementation decisions, block gates, and delivery criteria.
6. [`README.md`](./README.md) — supplied setup instructions, endpoints, and domain overview.

When documentation conflicts with source code, treat the unchanged source as evidence of current behavior and record the discrepancy. Do not silently rewrite documentation or code to make them agree.

## Challenge priorities

Apply this priority order:

1. Preserve the original baseline and establish an isolated runtime environment.
2. Reproduce a reported symptom under documented conditions.
3. Capture request, response, timing, logs, PostgreSQL state, and Redis state as applicable.
4. Confirm the root cause rather than relying only on suspicious code.
5. Add a deterministic characterization test that fails against the original implementation.
6. Apply the smallest correction that addresses the confirmed root cause.
7. Re-run the unchanged test as a regression test.
8. Verify related normal flows and update the analysis and diagrams.

Do not start a production-code fix before steps 1–5 are complete for that issue unless the user explicitly changes the workflow.

## Scope boundaries

### In scope

- Reproducing symptoms described by `INSTRUCTIONS.md`.
- Root-cause analysis.
- Minimal changes to existing controllers, services, DTOs, entities, configuration, and tests when required by confirmed evidence.
- Focused diagnostic logging needed for reproduction.
- Characterization, unit, integration, concurrency, and e2e regression tests.
- Documentation of evidence, decisions, results, and residual risks.
- Current-flow and corrected-flow Mermaid diagrams.

### Out of scope by default

- New product features.
- Splitting the modular monolith into microservices.
- New queues, event buses, CQRS, or architectural layers.
- Replacing NestJS, TypeORM, PostgreSQL, or Redis.
- Authentication or authorization as a new feature.
- Broad dependency upgrades unrelated to a reproduced issue.
- API contract changes that are not required for correctness.
- Unmeasured performance refactors.
- Broad formatting, renaming, folder movement, or cleanup.
- Deployment redesign.

If a proposed action crosses these boundaries, stop and obtain explicit user approval.

## Evidence vocabulary

Use these labels consistently:

- **Reported symptom**: behavior described in `INSTRUCTIONS.md`.
- **Static finding**: behavior or risk visible directly in source/configuration.
- **Hypothesis**: a possible explanation that has not been reproduced.
- **Reproduced issue**: behavior observed under documented conditions.
- **Confirmed root cause**: explanation supported by reproduction and code evidence.
- **Characterization test**: failing test that captures the original behavior before a fix.
- **Regression test**: the same test passing after the fix.
- **Residual risk**: relevant behavior not fully eliminated or verified.

Never present a static hypothesis as a confirmed runtime root cause.

## Issue traceability

Assign every investigated problem a stable case ID. Start with the candidate IDs in `CURRENT_STATE_ANALYSIS.md` and preserve an ID once evidence refers to it.

Each case record must contain:

```text
Case ID
Reported symptom
Current status
Hypothesis
Preconditions and fixture data
Exact request or invocation
Expected result
Observed result
Elapsed time
Application logs
PostgreSQL before and after
Redis before and after
Reproduction frequency
Affected source files and lines
Characterization test path
Confirmed root cause
Correction rationale
Verification result
Residual risk
```

Allowed status progression:

```text
candidate -> reproduction-designed -> reproduced -> root-cause-confirmed
          -> characterization-test-added -> fixed -> regression-verified
```

If evidence disproves a hypothesis, mark it rejected and preserve the reason. Do not force the test to support the original assumption.

## Runtime and container safety

The supplied `compose.yaml` defines PostgreSQL and Redis only. The NestJS API is currently intended to run on the host according to `README.md`; there is no application Dockerfile or application service in Compose.

Before starting anything:

1. Verify Node.js, pnpm, Docker, and Compose versions.
2. Inspect existing containers, networks, volumes, and ports 3000, 5432, and 6379.
3. Avoid interfering with unrelated local services.
4. Use explicit challenge-specific environment values.
5. Record whether Redis database `0` or `1` is active.
6. Use strict timeouts for requests and tests that may hang.

Do not:

- Run containers or install dependencies without user authorization.
- Delete Docker volumes as part of normal setup.
- Use `docker compose down -v` without explicit approval.
- Destroy or reuse unrelated PostgreSQL/Redis data.
- Expose new host ports unnecessarily.
- Treat `synchronize: true` startup changes as harmless; capture schema state.

Prefer recoverable, isolated setup and deterministic fixture reset between cases.

## Reproduction workflow

For each candidate issue:

1. Write a reproduction design without changing production code.
2. Reset the case-specific data state.
3. Execute the smallest observable request sequence.
4. Capture all relevant evidence.
5. Repeat intermittent scenarios enough times to estimate frequency.
6. For nondeterministic or timing-dependent behavior, create controlled test seams using mocks, fake timers, or synchronization barriers in test code.
7. Confirm that the test fails for the expected reason.
8. Only then propose the production correction.

External HTTP reproduction is preferred before test instrumentation when practical. Test-only controls are appropriate when randomness, concurrency, or extreme retry duration prevents reliable external reproduction.

## Implementation rules

- Preserve the modular NestJS structure.
- Prefer localized changes over new abstractions.
- Keep endpoint contracts stable unless the existing contract is itself the confirmed defect.
- Do not combine unrelated fixes.
- Do not refactor surrounding code merely because it could be cleaner.
- Await asynchronous operations whose result affects correctness.
- Use database transaction/concurrency semantics when evidence requires atomicity; do not emulate atomicity only in application memory.
- Keep cache identity and invalidation tied to existing endpoint semantics.
- Return errors that are accurate and actionable without creating a new error framework.
- Add comments only where the reason cannot be expressed clearly by code and tests.

## Test rules

- A characterization test must fail against the baseline for the expected reason.
- Tests must be deterministic; do not depend on an uncontrolled `Math.random()` outcome.
- Use fake timers for retry-duration tests when real waiting adds no evidence.
- Use synchronization barriers or controlled repository behavior for race-condition tests.
- Isolate PostgreSQL and Redis state between cases.
- Close Nest applications, database connections, cache clients, timers, and open handles.
- Add a timeout intentionally when validating a non-completing flow.
- Verify both failure behavior and the closest normal flow.
- Do not weaken an assertion merely to make a test pass.

The existing `pnpm run lint` script uses `--fix` and is therefore mutating. Use a non-fixing lint invocation for baseline verification, or inspect the diff immediately and revert only agent-created formatting changes with care. Do not run formatting across unrelated files.

## Documentation and diagram requirements

Every confirmed issue must be documented with:

- A concise symptom and impact statement.
- Reproduction preconditions and exact steps.
- Before-state evidence.
- Confirmed root cause with source references.
- Alternatives considered and why the selected correction is minimal.
- After-state evidence.
- Characterization/regression test reference.
- Residual risk.

Every confirmed issue must also include two comparable Mermaid diagrams:

1. Current flow, with the failure point marked.
2. Corrected flow, with the intervention point marked and unchanged components preserved.

Use small diagrams rather than one unreadable graph. Keep stable node IDs and layout between before/after versions. Use labels and shapes in addition to color for accessibility.

The future interactive HTML report must be self-contained and must not add runtime dependencies to the NestJS application. Its content must match the Markdown analysis; it is a presentation layer, not a separate source of truth.

## Verification gates

### Gate A — Baseline ready

- Commit and working-tree state recorded.
- Runtime prerequisites inspected.
- Isolated data strategy documented.
- No production code changed.

### Gate B — Issue reproduced

- Exact reproduction recorded.
- Evidence captured.
- Root cause confirmed or hypothesis rejected.
- Failing deterministic characterization test exists.

### Gate C — Fix ready

- Minimal code change implemented.
- Characterization test now passes unchanged.
- Closest normal flows pass.
- No unrelated diff exists.

### Gate D — Delivery ready

- Build and non-mutating lint verification pass.
- Relevant unit/integration/e2e tests pass.
- Before/after evidence is documented.
- Current/fixed diagrams are updated.
- Residual risks and out-of-scope observations are explicit.

## Git discipline

- Preserve user changes and unrelated files.
- Review `git status` and the relevant diff before and after each case.
- Do not use destructive reset or checkout commands.
- Do not commit, push, open a pull request, or rewrite history unless explicitly requested.
- Keep each root-cause change logically separable even when commits are not requested.

## Current focus

The reproduction and correction phases against baseline commit `4fd0bbf6ab53b83e96867454dd17e1005c9b46f3` are complete. Every correction block B1–B5 is regression-verified, the final non-mutating build/type/lint/test gate passes, and `ANALYSIS_REPORT.html` is the local self-contained presentation artifact.

Any further work should preserve the verified behavior, treat CS-12 and CS-14 as explicit residual risks, and avoid new features or architectural redesign unless separately authorized.
