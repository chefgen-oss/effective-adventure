import {
  BudgetGovernor,
  BudgetExceeded,
  estimateTokens,
  countPromptTokens,
  countMessageTokens,
  PROVIDER_RATES,
} from '../src/index.js';

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message}`);
  }
}

function assertEqual(actual, expected, message) {
  if (actual === expected) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message} — expected ${expected}, got ${actual}`);
  }
}

function assertGreater(actual, threshold, message) {
  if (actual > threshold) {
    passed++;
  } else {
    failed++;
    console.error(`FAIL: ${message} — expected > ${threshold}, got ${actual}`);
  }
}

// estimateTokens tests
console.log('estimateTokens:');
assertEqual(estimateTokens(null), 0, 'null returns 0');
assertEqual(estimateTokens(undefined), 0, 'undefined returns 0');
assertEqual(estimateTokens(''), 0, 'empty string returns 0');

const short = estimateTokens('Short text');
const long = estimateTokens('This is a much longer piece of text that should obviously have more tokens than the short version because there are simply more words and characters involved in the estimation process');
assertGreater(long, short, 'long text has more tokens than short');
console.log(`  short=${short}, long=${long}`);

// countMessageTokens tests
console.log('countMessageTokens:');
const basicTokens = countMessageTokens({ role: 'user', content: 'Hello world' });
assertGreater(basicTokens, 0, 'basic message has tokens');
console.log(`  basic=${basicTokens}`);

const toolTokens = countMessageTokens({
  role: 'assistant',
  tool_calls: [{ function: { name: 'get_weather', arguments: '{"location":"Paris"}' } }]
});
assertGreater(toolTokens, 0, 'tool call message has tokens');
console.log(`  tool=${toolTokens}`);

// countPromptTokens tests
console.log('countPromptTokens:');
const promptTokens = countPromptTokens([
  { role: 'system', content: 'You are a helpful assistant.' },
  { role: 'user', content: 'Hello' },
]);
assertGreater(promptTokens, 0, 'prompt has tokens');
console.log(`  prompt=${promptTokens}`);

// PROVIDER_RATES tests
console.log('PROVIDER_RATES:');
assert(PROVIDER_RATES.meta['muse-spark-1.1'] !== undefined, 'meta muse-spark-1.1 exists');
assert(PROVIDER_RATES.openai['gpt-5.6-sol'] !== undefined, 'openai gpt-5.6-sol exists');
assert(PROVIDER_RATES.anthropic['claude-fable-5'] !== undefined, 'anthropic claude-fable-5 exists');
assertEqual(PROVIDER_RATES.meta['muse-spark-1.1'].input, 1.25, 'meta input rate correct');
assertEqual(PROVIDER_RATES.meta['muse-spark-1.1'].output, 4.25, 'meta output rate correct');

// BudgetGovernor.estimateCost tests
console.log('BudgetGovernor.estimateCost:');
const gov = new BudgetGovernor({ maxCostUsd: 1.00, model: 'muse-spark-1.1', provider: 'meta' });
const costEstimate = gov.estimateCost([{ role: 'user', content: 'Write a function to sort an array.' }], { max_tokens: 1024 });
assertGreater(costEstimate.inputTokens, 0, 'input tokens > 0');
assertGreater(costEstimate.estimatedOutputTokens, 0, 'estimated output tokens > 0');
assertGreater(costEstimate.estimatedCost, 0, 'estimated cost > 0');
assertEqual(costEstimate.withinBudget, true, 'within budget for small request');

const overBudgetGov = new BudgetGovernor({ maxCostUsd: 0.001, model: 'muse-spark-1.1', provider: 'meta' });
const overEstimate = overBudgetGov.estimateCost([
  { role: 'user', content: 'Write a very long and detailed essay about the history of artificial intelligence from its inception in the 1950s through modern transformer architectures, covering every major milestone.' }
], { max_tokens: 8192 });
assertEqual(overEstimate.withinBudget, false, 'detects over-budget estimates');
console.log(`  estimate: input=${costEstimate.inputTokens}, output=${costEstimate.estimatedOutputTokens}, cost=$${costEstimate.estimatedCost}`);

// BudgetGovernor.wrap tests
console.log('BudgetGovernor.wrap:');

async function createMockStream(chunks) {
  async function* generator() {
    for (const chunk of chunks) {
      yield chunk;
    }
  }
  return generator();
}

// Test 1: pass through chunks under budget
{
  const governor = new BudgetGovernor({ maxCostUsd: 10.00, model: 'muse-spark-1.1', provider: 'meta' });
  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { content: 'Hello' } }] },
      { choices: [{ delta: { content: ' world' } }] },
    ])
  );

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk.choices?.[0]?.delta?.content || '');
  }

  assertEqual(results.join(''), 'Hello world', 'passes through chunks under budget');
  assertGreater(governor.stats.currentCost, 0, 'tracks cost');
}

// Test 2: aborts stream when budget exceeded
{
  const governor = new BudgetGovernor({ maxCostUsd: 0.001, model: 'muse-spark-1.1', provider: 'meta' });
  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { content: 'This is a very long response that will definitely exceed the tiny budget limit we have set for this test because it has many tokens.' } }] },
      { choices: [{ delta: { content: ' More content to ensure we blow past the budget threshold.' } }] },
    ])
  );

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk.choices?.[0]?.delta?.content || '');
  }

  const joined = results.join('');
  assert(joined.includes('BUDGET SHIELD'), 'aborts with BUDGET SHIELD message');
  assertEqual(governor.stats.aborted, true, 'marks as aborted');
}

// Test 3: tracks tool call costs
{
  const governor = new BudgetGovernor({ maxCostUsd: 10.00, model: 'muse-spark-1.1', provider: 'meta' });
  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { tool_calls: [{ function: { name: 'search', arguments: '{"q":"test"}' } }] } }] },
    ])
  );

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  assertGreater(governor.stats.outputTokens, 0, 'tracks output tokens for tool calls');
}

// Test 4: exposes stats object
{
  const governor = new BudgetGovernor({ maxCostUsd: 5.00, model: 'gpt-5.6-luna', provider: 'openai' });
  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { content: 'Test response.' } }] },
    ])
  );

  for await (const chunk of stream) {}

  const stats = governor.stats;
  assertEqual(stats.model, 'gpt-5.6-luna', 'stats.model correct');
  assertEqual(stats.provider, 'openai', 'stats.provider correct');
  assertGreater(stats.currentCost, 0, 'stats.currentCost > 0');
  assertEqual(stats.aborted, false, 'stats.aborted false');
}

// Test 5: cancels stream on demand
{
  const governor = new BudgetGovernor({ maxCostUsd: 10.00, model: 'muse-spark-1.1', provider: 'meta' });
  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { content: 'Response part 1.' } }] },
      { choices: [{ delta: { content: 'Response part 2.' } }] },
      { choices: [{ delta: { content: 'Response part 3.' } }] },
    ])
  );

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk.choices?.[0]?.delta?.content || '');
    if (results.length === 1) stream.cancel();
  }

  assert(results.length >= 1, 'received at least one chunk before cancel');
  assertEqual(governor.stats.aborted, true, 'marks as aborted after cancel');
}

// Test 6: onBudgetExceeded callback
{
  let capturedErr = null;
  const handler = (err) => { capturedErr = err; };
  const governor = new BudgetGovernor({
    maxCostUsd: 0.0001,
    model: 'muse-spark-1.1',
    provider: 'meta',
    onBudgetExceeded: handler,
  });

  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { content: 'This response is way too long and will exceed the minuscule budget.' } }] },
    ])
  );

  for await (const chunk of stream) {}

  assertEqual(capturedErr !== null, true, 'onBudgetExceeded called');
  assert(capturedErr instanceof BudgetExceeded, 'callback receives BudgetExceeded');
}

// Test 7: reset clears state
{
  const governor = new BudgetGovernor({ maxCostUsd: 10.00, model: 'muse-spark-1.1', provider: 'meta' });
  const stream = await governor.wrap(
    () => createMockStream([
      { choices: [{ delta: { content: 'Hello' } }] },
    ])
  );

  for await (const chunk of stream) {}
  assertGreater(governor.stats.currentCost, 0, 'cost > 0 before reset');

  governor.reset();
  assertEqual(governor.stats.currentCost, 0, 'cost = 0 after reset');
  assertEqual(governor.stats.outputTokens, 0, 'outputTokens = 0 after reset');
  assertEqual(governor.stats.aborted, false, 'aborted = false after reset');
}

// Test 8: empty stream
{
  const governor = new BudgetGovernor({ maxCostUsd: 5.00, model: 'muse-spark-1.1', provider: 'meta' });
  const stream = await governor.wrap(() => createMockStream([]));

  const results = [];
  for await (const chunk of stream) {
    results.push(chunk);
  }

  assertEqual(results.length, 0, 'empty stream produces no chunks');
  assertEqual(governor.stats.currentCost, 0, 'cost = 0 for empty stream');
}

// Test 9: custom rate card
{
  const governor = new BudgetGovernor({
    maxCostUsd: 5.00,
    model: 'custom-model',
    rateCard: { input: 0.50, output: 1.50 },
  });

  const result = governor.estimateCost([
    { role: 'user', content: 'Test prompt.' }
  ], { max_tokens: 1024 });

  assertGreater(result.estimatedCost, 0, 'custom rate card works');
}

// BudgetExceeded tests
console.log('BudgetExceeded:');
{
  const err = new BudgetExceeded(2.50, 2.00, 'muse-spark-1.1');
  assertEqual(err.name, 'BudgetExceeded', 'error name');
  assertEqual(err.actualCost, 2.50, 'actualCost');
  assertEqual(err.budget, 2.00, 'budget');
  assertEqual(err.model, 'muse-spark-1.1', 'model');
  assert(err.message.includes('2.50'), 'message contains actualCost');
  assert(err.message.includes('2.00'), 'message contains budget');
}

// Summary
console.log('');
console.log(`Results: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
