# Budget Shield — Implementation Plan

## Goal
Ship `@meta-ai/budget-shild` v1.0.0: a zero-config ESM npm module that wraps any OpenAI-compatible streaming response, counts tokens in real time, and aborts the stream before the invoice exceeds a developer-set USD ceiling.

## Design Decisions (resolved)

### 1. `wrap()` API shape
```ts
wrap(streamOrFactory: AsyncIterable | (() => AsyncIterable), options?: { messages?: Message[]; max_tokens?: number }): WrappedStream
```
- Accepts a raw async iterable or a factory function. Auto-detect: if `typeof streamOrFactory === 'function'`, call it; otherwise use directly.
- Optional `messages` array triggers input-token pre-charge via `estimateCost()` at wrap time.
- Returns a `WrappedStream` object implementing `Symbol.asyncIterator` plus `cost`, `aborted`, `remaining`, `stats`, and `cancel()`.

### 2. State ownership
All live state (`_currentCost`, `_aborted`, `_outputTokens`, `_inputTokens`) lives on the `BudgetGovernor` instance. The `WrappedStream` getters delegate to `governor.stats`. No closure-captured locals.

### 3. Parallel allocator scope
One `ParallelBudgetAllocator` per `wrap()` call. It tracks concurrent tool-call streams within a single request. Not shared across multiple `wrap()` calls on the same governor.

### 4. Abort behavior
When `currentCost >= maxCostUsd`:
- Set `governor._aborted = true`.
- Emit one terminal chunk with `finish_reason: 'budget_exceeded'` and a `[BUDGET SHIELD: ...]` message.
- Call `onBudgetExceeded` callback if registered.
- Break the loop and release the allocator.

### 5. Provider rate cards
Built-in `PROVIDER_RATES` for Meta (`muse-spark-1.1`), OpenAI (`gpt-5.6-*`, `gpt-5.5*`, `o3*`), Anthropic (`claude-fable-5`, `claude-opus-4.8`, etc.), and Google (`gemini-3.5-pro`, etc.). Accept a custom `rateCard` in the constructor for unknown models.

## Implementation Steps

1. **Fix `src/index.js`**
   - Remove closure-captured `currentCost`, `outputTokens`, `aborted` from `wrap()`.
   - Use `governor._currentCost`, `governor._aborted`, `governor._outputTokens` everywhere inside `processStream()`.
   - Update return object getters to delegate to `governor.stats`.
   - Add input-token pre-charge when `options.messages` is provided.
   - Auto-detect iterable vs factory.

2. **Fix `test/index.test.js`**
   - Update `createMockStream` helper to match the new API.
   - Add test: `wrap()` accepts raw async iterable.
   - Add test: `wrap()` accepts factory function.
   - Add test: input tokens are charged when `messages` is passed.
   - Keep all existing behavioral tests.

3. **Add `README.md`**
   - One-line install.
   - 10-line usage example.
   - Provider rate-card table.
   - License: MIT.

4. **Validate**
   - Run `node test/index.test.js` — 100% pass.
   - Run `node -e "import('./src/index.js').then(m => console.log(Object.keys(m)))"` — confirm exports.
   - No external dependencies beyond Node.js built-ins.

## Out of Scope
- No CLI binary.
- No GitHub Action.
- No UI.
- No real network calls.
- No tokenizer library dependency (use heuristic estimator).

## File Map
```
src/index.js        # Engine (~280 lines)
test/index.test.js  # Custom runner (~300 lines)
README.md           # Usage docs
package.json        # Already exists
```

## Risk
Heuristic token estimation may drift 10–20% from provider billing. Acceptable for a budget governor; flagged in README.
