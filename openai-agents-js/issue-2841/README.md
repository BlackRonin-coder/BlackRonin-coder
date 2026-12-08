# OpenAI Agents JS — issue #2841: reasoning/tool UI event order

Independent candidate correction for [openai/openai-agents-js#2841](https://github.com/openai/openai-agents-js/issues/2841).

## Files

- [issue2841_candidate.patch](./issue2841_candidate.patch) — patch for `packages/agents-extensions/src/ai-sdk-ui/uiMessageStream.ts`.
- [issue2841-reconciliation.test.ts](./issue2841-reconciliation.test.ts) — focused Vitest reproduction, regression, lifecycle, and integration tests.

## Design

- The default adapter forwards **user-visible reasoning summary deltas** as they arrive, tracks response-scoped blocks, and reconciles final summaries without silently losing trailing or revised text.
- An **optional strict presentation mode** holds tool-card rendering until completed reasoning is available: `createAiSdkUiMessageStream(source, { strictReasoningOrder: true })`.
- Strict mode has bounded event count, approximate memory use, and waiting time. Limit failures are explicit.
- Human approval requests bypass the presentation hold to protect liveness. Tool execution and authorization are unchanged.

**Trade-offs:** Strict mode can delay tool-card display and its approval escape path is an intentional ordering exception. In default low-latency mode, a corrected completion may appear after a tool card. The two modes offer different latency/ordering guarantees.

## Verification (8 December 2026)

- Upstream baseline commit: `c47bb2df7585d0ef351619470f1a07126f703a98`.
- Red/green: two selected regression cases fail on unmodified SDK and pass with the candidate.
- Focused tests: **18 passed, 0 failed**.
- Agents Extensions test suite: **1,212 passed, 0 failed**, across 29 files.
- TypeScript JS/MJS build and package type checks: **zero errors**.
- Runner/tool/UI-reader integration verified using a scripted provider.
- **Not verified:** live OpenAI API provider, upstream CI, production acceptance or maintainer review.

## Reproduce

Clone `openai/openai-agents-js` at the pinned baseline commit and install the repository's pinned pnpm dependencies. Apply the patch from the SDK root, then copy the test file to `packages/agents-extensions/test/ai-sdk-ui/issue2841-reconciliation.test.ts`.

```bash
git apply issue2841_candidate.patch
corepack pnpm exec tsc-multi --maxWorkers 1
corepack pnpm --filter @openai/agents-extensions build-check
VITE_CONFIG_NATIVE_IGNORE_WARNING=true corepack pnpm exec vitest run packages/agents-extensions/test
```

This is an independent, publicly reviewable candidate—not a merged upstream fix.