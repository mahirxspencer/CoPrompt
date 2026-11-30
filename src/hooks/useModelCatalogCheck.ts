'use client';

import { useEffect, useState } from 'react';
import { LlmProvider } from '@/types/room';
import { catalogModelId } from '@/lib/providers';

export type CatalogStatus = 'idle' | 'checking' | 'found' | 'missing' | 'error';

const catalogCache = new Map<LlmProvider, string[]>();

async function fetchCatalogIds(
  provider: LlmProvider,
  apiKey: string,
  signal: AbortSignal
): Promise<string[]> {
  if (provider === 'google') {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(
        apiKey
      )}&pageSize=200`,
      { signal }
    );
    if (!res.ok) throw new Error(`Google catalog HTTP ${res.status}`);
    const json = await res.json();
    return ((json.models || []) as Array<{ name?: string }>).map((m) =>
      String(m.name || '').replace(/^models\//, '').toLowerCase()
    );
  }

  const res = await fetch('https://openrouter.ai/api/v1/models', { signal });
  if (!res.ok) throw new Error(`OpenRouter catalog HTTP ${res.status}`);
  const json = await res.json();
  return ((json.data || []) as Array<{ id?: string }>).map((m) => String(m.id || '').toLowerCase());
}

/**
 * Checks a custom model ID against the provider's public catalog. Advisory only:
 * catalogs lag behind launches, so a miss is a warning, never a block.
 */
export function useModelCatalogCheck(
  modelId: string,
  apiKey: string,
  provider: LlmProvider | null,
  enabled: boolean
): CatalogStatus {
  const [status, setStatus] = useState<CatalogStatus>('idle');

  useEffect(() => {
    if (!enabled || !provider || !apiKey.trim() || !modelId.trim()) {
      setStatus('idle');
      return;
    }

    const target = catalogModelId(modelId, provider);
    const controller = new AbortController();
    let cancelled = false;

    const timer = setTimeout(async () => {
      const cached = catalogCache.get(provider);
      if (cached) {
        setStatus(cached.includes(target) ? 'found' : 'missing');
        return;
      }

      setStatus('checking');
      try {
        const ids = await fetchCatalogIds(provider, apiKey, controller.signal);
        if (cancelled) return;
        catalogCache.set(provider, ids);
        setStatus(ids.includes(target) ? 'found' : 'missing');
      } catch {
        if (!cancelled) setStatus('error');
      }
    }, 600);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [modelId, apiKey, provider, enabled]);

  return status;
}
