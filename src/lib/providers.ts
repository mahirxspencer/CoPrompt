import { ApiProviderChoice, LlmProvider } from '@/types/room';

/**
 * Google AI Studio keys use `AIza…` or the newer `AQ.…` format; everything else is
 * treated as an OpenRouter key. Settings can override this with an explicit provider.
 */
export function detectProviderFromKey(apiKey: string): LlmProvider {
  const trimmed = apiKey.trim();
  return trimmed.startsWith('AIza') || trimmed.startsWith('AQ.') ? 'google' : 'openrouter';
}

/**
 * The provider a request will actually use, or null when there is no key at all.
 * An explicit choice always wins over the key prefix.
 */
export function resolveKeyProvider(
  apiKey: string,
  choice: ApiProviderChoice
): LlmProvider | null {
  if (!apiKey.trim()) return null;
  if (choice === 'openrouter' || choice === 'google') return choice;
  return detectProviderFromKey(apiKey);
}

/**
 * Room model IDs are stored in OpenRouter form. Google only serves its own Gemini
 * models, so anything else would fail at request time.
 */
export function isModelCompatibleWithProvider(modelId: string, provider: LlmProvider): boolean {
  const id = modelId.trim().toLowerCase();
  if (!id) return true;
  if (provider === 'google') {
    return id.startsWith('google/') || id.startsWith('gemini');
  }
  return true;
}

export function providerLabel(provider: LlmProvider): string {
  return provider === 'google' ? 'Google AI Studio' : 'OpenRouter';
}

/**
 * Whether a single message's model can be regenerated with this key. Used by Retry,
 * which reuses the message's own model rather than the room's current selection.
 */
export function isModelBlockedForProvider(
  modelId: string | null | undefined,
  provider: LlmProvider | null
): boolean {
  if (!provider || !modelId) return false;
  return !isModelCompatibleWithProvider(modelId, provider);
}

/**
 * Why a Run would be pointless with the current key, or null when it would work.
 * Whisper messages never call a model, so they are unaffected by this.
 */
export function incompatibleModelReason(
  modelA: string,
  modelB: string,
  compareMode: boolean,
  provider: LlmProvider | null
): string | null {
  if (!provider) return null;
  const suffix = `${providerLabel(provider)} can only call Gemini models.`;
  if (!isModelCompatibleWithProvider(modelA, provider)) {
    return `Model A (${modelA}) needs an OpenRouter key — ${suffix}`;
  }
  if (compareMode && !isModelCompatibleWithProvider(modelB, provider)) {
    return `Model B (${modelB}) needs an OpenRouter key — ${suffix}`;
  }
  return null;
}

/** Model id as the provider's catalog lists it (Google drops the `google/` prefix). */
export function catalogModelId(modelId: string, provider: LlmProvider): string {
  const id = modelId.trim().toLowerCase();
  return provider === 'google' ? id.replace(/^google\//, '') : id;
}
