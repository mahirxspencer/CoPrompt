import { MessageNode, TokenUsage } from '@/types/room';

export type ModelPricing = {
  label: string;
  inputPerMTok: number; // USD per 1M input tokens (OpenRouter list price)
  outputPerMTok: number; // USD per 1M output tokens
};

/**
 * Approximate OpenRouter list prices in USD per 1M tokens.
 * Update these when the catalog changes; custom model IDs are reported as unpriced.
 */
export const MODEL_PRICING: Record<string, ModelPricing> = {
  'google/gemini-3.1-pro-preview': { label: 'Gemini 3.1 Pro', inputPerMTok: 2, outputPerMTok: 12 },
  'google/gemini-3.8-flash': { label: 'Gemini 3.8 Flash', inputPerMTok: 0.825, outputPerMTok: 4.125 },
  'google/gemini-3.1-flash-lite': { label: 'Gemini 3.1 Flash Lite', inputPerMTok: 0.25, outputPerMTok: 1.5 },
  // Retained so older rooms' and demo messages' historical usage still prices correctly.
  'google/gemini-2.5-pro': { label: 'Gemini 2.5 Pro', inputPerMTok: 1.25, outputPerMTok: 10 },
  'google/gemini-2.5-flash': { label: 'Gemini 2.5 Flash', inputPerMTok: 0.3, outputPerMTok: 2.5 },
  'anthropic/claude-sonnet-4.5': { label: 'Claude Sonnet 4.5', inputPerMTok: 3, outputPerMTok: 15 },
  'openai/gpt-4o': { label: 'GPT-4o', inputPerMTok: 2.5, outputPerMTok: 10 },
  'openai/o3': { label: 'o3', inputPerMTok: 2, outputPerMTok: 8 },
  'deepseek/deepseek-r1-0528': { label: 'DeepSeek R1 (0528)', inputPerMTok: 0.5, outputPerMTok: 2.18 },
  'meta-llama/llama-3.3-70b-instruct': { label: 'Llama 3.3 70B', inputPerMTok: 0.59, outputPerMTok: 0.79 },
};

export function getModelPricing(modelId?: string | null): ModelPricing | null {
  if (!modelId) return null;
  return MODEL_PRICING[modelId] || null;
}

/**
 * Approximate cost of a single call, or null when the model has no known pricing.
 */
export function estimateCostUsd(
  modelId: string | undefined | null,
  promptTokens: number,
  completionTokens: number
): number | null {
  const pricing = getModelPricing(modelId);
  if (!pricing) return null;
  const cost =
    (Math.max(0, promptTokens) / 1_000_000) * pricing.inputPerMTok +
    (Math.max(0, completionTokens) / 1_000_000) * pricing.outputPerMTok;
  // Round to sub-cent precision so displayed sums stay stable.
  return Math.round(cost * 1e8) / 1e8;
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '—';
  if (value === 0) return '$0.00';
  if (value < 0.01) return `$${value.toFixed(5)}`;
  if (value < 1) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

export function formatTokens(value: number): string {
  return Math.max(0, Math.round(value)).toLocaleString();
}

/** Rough characters/4 token estimate, used when a provider omits usage data. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateUsage(promptText: string, completionText: string): TokenUsage {
  const promptTokens = estimateTokens(promptText);
  const completionTokens = estimateTokens(completionText);
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
  };
}

export type ModelUsageSummary = {
  modelId: string | null;
  label: string;
  calls: number; // live (billed) calls
  demoCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  demoTokens: number;
  costUsd: number | null; // live only; null when no priced live calls
  demoCostUsd: number | null;
};

export type UsageSummary = {
  models: ModelUsageSummary[];
  calls: number; // live calls
  demoCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  demoTokens: number;
  costUsd: number | null; // live spend only
  demoCostUsd: number | null; // hypothetical demo cost, never billed
  hasUnpricedModels: boolean;
};

/**
 * Aggregates recorded token usage for a room's assistant messages.
 * Demo-stream replies are tracked separately: they cost nothing, so including them
 * in the spend total would overstate real usage.
 */
export function summarizeUsage(messages: MessageNode[]): UsageSummary {
  const byModel = new Map<string, ModelUsageSummary>();
  let calls = 0;
  let demoCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let demoTokens = 0;
  let pricedCalls = 0;
  let pricedCost = 0;
  let pricedDemoCalls = 0;
  let pricedDemoCost = 0;

  for (const message of messages) {
    if (message.role !== 'assistant' || !message.usage) continue;

    const key = message.modelId || 'unknown';
    let entry = byModel.get(key);
    if (!entry) {
      entry = {
        modelId: message.modelId || null,
        label: getModelPricing(message.modelId)?.label || message.modelId || 'Unknown model',
        calls: 0,
        demoCalls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        demoTokens: 0,
        costUsd: null,
        demoCostUsd: null,
      };
      byModel.set(key, entry);
    }

    const cost = estimateCostUsd(
      message.modelId,
      message.usage.promptTokens,
      message.usage.completionTokens
    );

    if (message.isDemo) {
      entry.demoCalls += 1;
      entry.demoTokens += message.usage.totalTokens;
      entry.demoCostUsd = cost === null ? null : (entry.demoCostUsd ?? 0) + cost;

      demoCalls += 1;
      demoTokens += message.usage.totalTokens;
      if (cost !== null) {
        pricedDemoCalls += 1;
        pricedDemoCost += cost;
      }
      continue;
    }

    entry.calls += 1;
    entry.promptTokens += message.usage.promptTokens;
    entry.completionTokens += message.usage.completionTokens;
    entry.totalTokens += message.usage.totalTokens;
    entry.costUsd = cost === null ? null : (entry.costUsd ?? 0) + cost;

    calls += 1;
    promptTokens += message.usage.promptTokens;
    completionTokens += message.usage.completionTokens;
    totalTokens += message.usage.totalTokens;
    if (cost !== null) {
      pricedCalls += 1;
      pricedCost += cost;
    }
  }

  // A model with only demo runs has costUsd === null; treat that as unpriced-live rather than unknown.
  const models = Array.from(byModel.values()).sort((a, b) => {
    const aCost = a.costUsd ?? 0;
    const bCost = b.costUsd ?? 0;
    if (bCost !== aCost) return bCost - aCost;
    return b.totalTokens + b.demoTokens - (a.totalTokens + a.demoTokens);
  });

  return {
    models,
    calls,
    demoCalls,
    promptTokens,
    completionTokens,
    totalTokens,
    demoTokens,
    costUsd: pricedCalls > 0 ? Math.round(pricedCost * 1e8) / 1e8 : null,
    demoCostUsd: pricedDemoCalls > 0 ? Math.round(pricedDemoCost * 1e8) / 1e8 : null,
    hasUnpricedModels: models.some((m) => m.calls > 0 && m.costUsd === null),
  };
}
