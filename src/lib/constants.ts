/** y-websocket document name for a room's shared prompt. */
export const PROMPT_DOC_PREFIX = 'coprompt-room-';

export const PRESET_MODELS = [
  {
    id: 'google/gemini-3.1-pro-preview',
    name: 'Gemini 3.1 Pro',
    provider: 'Google',
    badge: 'Flagship',
    description: 'High intelligence, deep context reasoning',
  },
  {
    id: 'google/gemini-3.8-flash',
    name: 'Gemini 3.8 Flash',
    provider: 'Google',
    badge: 'Fast',
    description: 'Ultra-fast, highly capable daily driver',
  },
  {
    id: 'google/gemini-3.1-flash-lite',
    name: 'Gemini 3.1 Flash Lite',
    provider: 'Google',
    badge: 'Light',
    description: 'Cheapest Gemini tier; good fallback under load',
  },
  {
    id: 'anthropic/claude-sonnet-4.5',
    name: 'Claude Sonnet 4.5',
    provider: 'Anthropic',
    badge: 'Coding Champion',
    description: 'Strong coding, review, and nuanced writing',
  },
  {
    id: 'openai/gpt-4o',
    name: 'GPT-4o',
    provider: 'OpenAI',
    badge: 'Omni',
    description: 'Multimodal versatility and quick responses',
  },
  {
    id: 'openai/o3',
    name: 'o3',
    provider: 'OpenAI',
    badge: 'Reasoning',
    description: 'Deliberate reasoning model for hard problems',
  },
  {
    id: 'deepseek/deepseek-r1-0528',
    name: 'DeepSeek R1 (0528)',
    provider: 'DeepSeek',
    badge: 'Open Weights',
    description: 'Open-weights reasoning model (0528 release)',
  },
  {
    id: 'meta-llama/llama-3.3-70b-instruct',
    name: 'Llama 3.3 70B',
    provider: 'Meta',
    badge: 'Open Source',
    description: 'Robust open-source instruction follower',
  },
];

/**
 * Options for a model dropdown. When the configured ID is not a preset, it is
 * appended first so the select never misrepresents which model will actually run.
 */
export function getModelSelectOptions(currentModelId: string) {
  if (PRESET_MODELS.some((model) => model.id === currentModelId)) {
    return PRESET_MODELS;
  }
  return [
    {
      id: currentModelId,
      name: `Custom: ${currentModelId}`,
      provider: 'Custom',
      badge: 'Custom',
      description: 'Custom model ID',
    },
    ...PRESET_MODELS,
  ];
}

export const DEFAULT_CONFIG = {
  modelA: 'google/gemini-3.8-flash',
  modelB: 'anthropic/claude-sonnet-4.5',
  compareMode: false,
  temperature: 0.7,
  activeLeafId: null,
};

export const DEFAULT_SYSTEM_PROMPT = `You are a helpful, precise, and creative AI assistant. Answer directly and concisely with clear formatting and syntax-highlighted code blocks where helpful.`;

/**
 * Model IDs that no longer exist in the OpenRouter catalog. Persisted rooms are
 * remapped to their current equivalent when loaded; custom IDs are left untouched.
 */
export const LEGACY_MODEL_ALIASES: Record<string, string> = {
  'google/gemini-2.5-flash': 'google/gemini-3.8-flash',
  'google/gemini-2.5-pro': 'google/gemini-3.1-pro-preview',
  'anthropic/claude-3.5-sonnet': 'anthropic/claude-sonnet-4.5',
  'openai/o3-mini': 'openai/o3',
  'deepseek/deepseek-r1': 'deepseek/deepseek-r1-0528',
};

export function resolveModelId(modelId: string): string {
  return LEGACY_MODEL_ALIASES[modelId] || modelId;
}
