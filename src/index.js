export class BudgetExceeded extends Error {
  constructor(actualCost, budget, model) {
    super(`Budget exceeded for ${model}: $${actualCost.toFixed(4)} spent against $${budget.toFixed(2)} limit`);
    this.name = 'BudgetExceeded';
    this.actualCost = actualCost;
    this.budget = budget;
    this.model = model;
  }
}

const PROVIDER_RATES = {
  meta: {
    'muse-spark-1.1': { input: 1.25, output: 4.25, cachedInput: 0.15 },
  },
  openai: {
    'gpt-5.6-sol': { input: 5.00, output: 30.00 },
    'gpt-5.6-terra': { input: 3.00, output: 18.00 },
    'gpt-5.6-luna': { input: 1.50, output: 8.00 },
    'gpt-5.5': { input: 2.50, output: 10.00 },
    'gpt-5.5-pro': { input: 5.00, output: 15.00 },
    'o3': { input: 10.00, output: 40.00 },
    'o3-mini': { input: 1.10, output: 4.40 },
  },
  anthropic: {
    'claude-fable-5': { input: 10.00, output: 50.00 },
    'claude-opus-4.8': { input: 10.94, output: 54.70 },
    'claude-sonnet-4.6': { input: 3.00, output: 15.00 },
    'claude-haiku-4.5': { input: 0.80, output: 4.00 },
  },
  google: {
    'gemini-3.5-pro': { input: 5.00, output: 15.00 },
    'gemini-3.1-pro': { input: 3.50, output: 10.50 },
    'gemini-2.5-pro': { input: 2.00, output: 6.00 },
  },
};

function getRateCard(model, provider) {
  if (provider && PROVIDER_RATES[provider] && PROVIDER_RATES[provider][model]) {
    return PROVIDER_RATES[provider][model];
  }
  for (const prov of Object.values(PROVIDER_RATES)) {
    if (prov[model]) return prov[model];
  }
  return null;
}

function estimateTokens(text) {
  if (!text) return 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  const chars = text.length;
  return Math.max(1, Math.round(words * 1.3 + chars * 0.15));
}

function countMessageTokens(message) {
  let total = 4;
  total += estimateTokens(message.content || '');
  if (message.tool_calls) {
    for (const tc of message.tool_calls) {
      total += estimateTokens(tc.function?.name || '');
      total += estimateTokens(tc.function?.arguments || '');
    }
  }
  if (message.tool_call_id) total += 4;
  if (message.role) total += 2;
  return total;
}

function countPromptTokens(messages) {
  let total = 0;
  for (const msg of messages) total += countMessageTokens(msg);
  if (messages.length > 0) total += 2;
  return total;
}

class ParallelBudgetAllocator {
  constructor(totalBudget) {
    this.totalBudget = totalBudget;
    this.remaining = totalBudget;
    this.activeCalls = new Map();
    this.lock = null;
  }

  register(callId, estimatedCost) {
    this.activeCalls.set(callId, {
      estimatedCost,
      actualCost: 0,
      startTime: Date.now(),
    });
    return this._reallocate();
  }

  update(callId, additionalCost) {
    const entry = this.activeCalls.get(callId);
    if (entry) {
      entry.actualCost += additionalCost;
      return this._reallocate();
    }
    return this.remaining;
  }

  release(callId) {
    this.activeCalls.delete(callId);
    return this._reallocate();
  }

  _reallocate() {
    const active = Array.from(this.activeCalls.values());
    if (active.length === 0) {
      return this.totalBudget;
    }

    const totalSpent = active.reduce((sum, e) => sum + e.actualCost, 0);
    const unallocated = this.totalBudget - totalSpent;
    const activeCount = active.length;

    if (activeCount === 0) return unallocated;

    const perCallBudget = Math.max(0.01, unallocated / activeCount);
    const minAllocation = 0.05;

    for (const entry of active) {
      const remaining = perCallBudget - entry.actualCost;
      if (remaining < minAllocation && unallocated > minAllocation) {
        const deficit = minAllocation - remaining;
        const others = active.filter(e => e !== entry);
        const othersRemaining = others.reduce((s, e) => s + (perCallBudget - e.actualCost), 0);
        if (othersRemaining > deficit) {
          for (const other of others) {
            const take = Math.min(deficit * (other.actualCost / totalSpent || 1 / others.length), (perCallBudget - other.actualCost) * 0.5);
            other.actualCost += take;
          }
          entry.actualCost = perCallBudget - minAllocation;
        }
      }
    }

    const newRemaining = active.reduce((s, e) => s + (perCallBudget - e.actualCost), 0);
    this.remaining = Math.max(0, newRemaining);
    return this.remaining;
  }
}

class BudgetGovernor {
  constructor(options = {}) {
    this.maxCostUsd = options.maxCostUsd ?? 5.00;
    this.model = options.model || 'muse-spark-1.1';
    this.provider = options.provider || 'meta';
    this.rateCard = options.rateCard || getRateCard(this.model, this.provider);
    this.onBudgetExceeded = options.onBudgetExceeded || null;
    this._allocator = null;
    this._currentCost = 0;
    this._inputTokens = 0;
    this._outputTokens = 0;
    this._aborted = false;
    this._callIdCounter = 0;
  }

  estimateCost(messages, options = {}) {
    const inputTokens = countPromptTokens(messages);
    const maxOutput = options.max_tokens || 4096;
    const estimatedOutputTokens = Math.round(maxOutput * 0.7);
    const rate = this.rateCard || { input: 1.25, output: 4.25 };
    const estimatedCost = (inputTokens / 1_000_000) * rate.input + (estimatedOutputTokens / 1_000_000) * rate.output;
    return {
      inputTokens,
      estimatedOutputTokens,
      estimatedCost: Math.round(estimatedCost * 10000) / 10000,
      withinBudget: estimatedCost < this.maxCostUsd,
    };
  }

  async wrap(streamFactory, options = {}) {
    const callId = ++this._callIdCounter;
    this._allocator = new ParallelBudgetAllocator(this.maxCostUsd);
    const callBudget = this._allocator.register(callId, this.maxCostUsd);

    const originalStream = await streamFactory();
    const governor = this;
    const rate = governor.rateCard || { input: 1.25, output: 4.25, cachedInput: 0.15 };

    async function* processStream() {
      try {
        for await (const chunk of originalStream) {
          if (governor._aborted) break;

          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content) {
            const tokens = estimateTokens(delta.content);
            governor._outputTokens += tokens;
            const costDelta = (tokens / 1_000_000) * rate.output;
            governor._currentCost += costDelta;
          }

          if (delta?.tool_calls) {
            for (const tc of delta.tool_calls) {
              if (tc.function?.arguments) {
                const tokens = estimateTokens(tc.function.arguments);
                governor._outputTokens += tokens;
                const costDelta = (tokens / 1_000_000) * rate.output;
                governor._currentCost += costDelta;
                governor._allocator.update(callId, costDelta);

                if (governor._currentCost >= governor.maxCostUsd) {
                  governor._aborted = true;
                  const err = new BudgetExceeded(governor._currentCost, governor.maxCostUsd, governor.model);
                  if (governor.onBudgetExceeded) governor.onBudgetExceeded(err);

                  yield {
                    choices: [{
                      delta: { content: '\n\n[BUDGET SHIELD: Tool call terminated. Actual spend: $' + governor._currentCost.toFixed(4) + ']' },
                      finish_reason: 'budget_exceeded',
                    }],
                    usage: null,
                  };
                  return;
                }
              }
            }
          }

          if (chunk.usage) {
            const usage = {
              ...chunk.usage,
              budget_governor_cost: Math.round(governor._currentCost * 10000) / 10000,
              budget_governor_remaining: Math.round((governor.maxCostUsd - governor._currentCost) * 10000) / 10000,
            };
            yield { ...chunk, usage };
          } else {
            yield chunk;
          }
        }
      } catch (err) {
        if (err.name !== 'AbortError' && err.message !== 'stream aborted by budget shield') {
          throw err;
        }
      } finally {
        governor._allocator.release(callId);
      }
    }

    return {
      [Symbol.asyncIterator]: processStream,
      get cost() { return governor._currentCost; },
      get aborted() { return governor._aborted; },
      get remaining() { return Math.max(0, governor.maxCostUsd - governor._currentCost); },
      get stats() {
        return governor.stats;
      },
      cancel() {
        governor._aborted = true;
        governor._allocator.release(callId);
      },
    };
  }

  get stats() {
    return {
      inputTokens: this._inputTokens,
      outputTokens: this._outputTokens,
      currentCost: Math.round(this._currentCost * 10000) / 10000,
      maxCostUsd: this.maxCostUsd,
      remaining: Math.round((this.maxCostUsd - this._currentCost) * 10000) / 10000,
      aborted: this._aborted,
      model: this.model,
      provider: this.provider,
    };
  }

  reset() {
    this._currentCost = 0;
    this._inputTokens = 0;
    this._outputTokens = 0;
    this._aborted = false;
    this._allocator = null;
  }
}

export { PROVIDER_RATES, estimateTokens, countPromptTokens, countMessageTokens, ParallelBudgetAllocator };
export { BudgetGovernor };
export default BudgetGovernor;