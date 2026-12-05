import { roomManager } from './roomManager';
import { assembleLlmContext } from '../src/lib/branchUtils';
import { estimateUsage } from '../src/lib/pricing';
import { TokenUsage, LlmProvider, ApiProviderChoice } from '../src/types/room';
import dotenv from 'dotenv';
import { detectProviderFromKey } from '../src/lib/providers';

dotenv.config({ path: '.env.local' });
dotenv.config();

export interface StreamPromptOptions {
  roomId: string;
  authorName: string;
  authorColor?: string;
  promptText: string;
  modelId: string;
  temperature: number;
  systemPrompt?: string;
  userApiKey?: string;
  compareGroupId?: string;
  parentId?: string | null;
  abortSignal?: AbortSignal;
  /** Regenerate an existing assistant message in place instead of appending a new one (retry). */
  reuseMessageId?: string;
  /** Explicit provider choice from Settings; 'auto' or omitted means detect from the key. */
  provider?: ApiProviderChoice;
  /** Force the local demo stream even when a key is available (used by tests). */
  demo?: boolean;
}

const DEMO_CHUNK_DELAY_MS = 15;
const DEMO_STREAM_ENABLED = process.env.COPROMPT_DEMO_STREAM !== 'false';

/** How long the connect phase may wait for response headers before releasing the room. */
const RESPONSE_TIMEOUT_MS = 45_000;

/** Same wording persistence uses, so a stopped stream and a restart-settled one read alike. */
const INTERRUPTED_EMPTY_TEXT =
  '⚠️ Response was interrupted before any content arrived. Use Retry to regenerate it.';

type LlmCredentials = {
  apiKey: string;
  provider: LlmProvider;
};

const PROVIDER_ENDPOINTS: Record<LlmProvider, string> = {
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
};

const PROVIDER_LABELS: Record<LlmProvider, string> = {
  openrouter: 'OpenRouter',
  google: 'Google AI Studio',
};

function resolveCredentials(
  userApiKey?: string,
  providerChoice?: ApiProviderChoice
): LlmCredentials | null {
  const hint = providerChoice && providerChoice !== 'auto' ? providerChoice : undefined;

  if (userApiKey) {
    return { apiKey: userApiKey, provider: hint || detectProviderFromKey(userApiKey) };
  }

  const googleKey = process.env.GOOGLE_AI_API_KEY || process.env.GEMINI_API_KEY;
  if (hint === 'google') {
    return googleKey ? { apiKey: googleKey, provider: 'google' } : null;
  }
  if (hint === 'openrouter') {
    return process.env.OPENROUTER_API_KEY
      ? { apiKey: process.env.OPENROUTER_API_KEY, provider: 'openrouter' }
      : null;
  }
  if (process.env.OPENROUTER_API_KEY) {
    return { apiKey: process.env.OPENROUTER_API_KEY, provider: 'openrouter' };
  }
  if (googleKey) {
    return { apiKey: googleKey, provider: 'google' };
  }
  return null;
}

/**
 * Room model IDs follow OpenRouter naming (`google/gemini-2.5-flash`); Google expects the bare id.
 */
function toProviderModelId(modelId: string, provider: LlmProvider): string {
  return provider === 'google' ? modelId.replace(/^google\//, '') : modelId;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Canned response used when no API key is configured, so the full streaming path
 * (room lock, context assembly, chunk broadcast, usage accounting) can be exercised offline.
 */
function demoResponseText(modelId: string, promptText: string, hasSystemPrompt: boolean): string {
  const modelLabel = modelId.split('/').pop() || modelId;
  const quotedPrompt = truncate(promptText, 220) || '(empty prompt)';

  return [
    `**Demo response — ${modelLabel}**`,
    '',
    `No OpenRouter API key is configured, so this reply was generated locally from your prompt:`,
    '',
    `> ${quotedPrompt}`,
    '',
    `This stream travels the same server path a live model would: the room-wide generation lock is held, whispers and margin comments stay out of the assembled context, and every chunk is broadcast to all collaborators in the room.`,
    '',
    '```ts',
    '// Settings → API Key (BYOK), or OPENROUTER_API_KEY in .env.local',
    'const provider = "openrouter";',
    '```',
    '',
    hasSystemPrompt
      ? 'Your shared System Instructions were assembled into the request, but the demo does not echo them back.'
      : 'Tip: edit the shared System Instructions in the sidebar to steer every model in this room.',
  ].join('\n');
}

/**
 * Broadcasts a locally generated response through the normal chunk protocol.
 */
async function streamDemoResponse(options: {
  roomId: string;
  messageId: string;
  modelId: string;
  promptText: string;
  contextPromptText: string;
  systemPrompt?: string;
  abortSignal?: AbortSignal;
}): Promise<string> {
  const { roomId, messageId, modelId, promptText, contextPromptText, systemPrompt, abortSignal } = options;
  const fullText = demoResponseText(modelId, promptText, Boolean(systemPrompt?.trim()));
  const chunks = fullText.match(/\s+|\S+/g) || [];
  let accumulated = '';

  try {
    for (const chunk of chunks) {
      if (abortSignal?.aborted) break;
      accumulated += chunk;
      roomManager.broadcastToRoom(roomId, {
        type: 'STREAM_CHUNK',
        messageId,
        chunk,
      });
      await sleep(DEMO_CHUNK_DELAY_MS);
    }
  } finally {
    const usage = estimateUsage(contextPromptText, accumulated);
    roomManager.updateMessageContent(roomId, messageId, accumulated, false);
    roomManager.updateMessageUsage(roomId, messageId, usage);
    roomManager.broadcastToRoom(roomId, {
      type: 'STREAM_END',
      messageId,
      fullContent: accumulated,
      usage,
      isDemo: true,
    });
  }

  return accumulated;
}

export async function streamSingleModelResponse(options: StreamPromptOptions): Promise<string> {
  const {
    roomId,
    modelId,
    temperature,
    systemPrompt,
    userApiKey,
    compareGroupId,
    parentId,
    abortSignal,
    promptText,
  } = options;

  const credentials = resolveCredentials(userApiKey, options.provider);
  const useDemoStream = options.demo === true || (!credentials && DEMO_STREAM_ENABLED);

  if (!credentials && !useDemoStream) {
    throw new Error(
      'No API key found. Add an OpenRouter or Google AI Studio key in Settings (BYOK), or set OPENROUTER_API_KEY / GOOGLE_AI_API_KEY in .env.local.'
    );
  }

  const room = roomManager.getOrCreateRoom(roomId);

  // Assemble active branch conversation history strictly excluding whispers
  const contextMessages = assembleLlmContext(room.messages, room.config.activeLeafId, systemPrompt);
  const contextPromptText = contextMessages.map((m) => m.content).join('\n');

  // Create (or reset, when retrying) the assistant placeholder message in room state
  const reusedMessage = options.reuseMessageId
    ? roomManager.resetMessage(roomId, options.reuseMessageId, { modelId, isDemo: useDemoStream })
    : null;

  const assistantMsg =
    reusedMessage ||
    roomManager.addMessage(roomId, {
      parentId: parentId !== undefined ? parentId : room.config.activeLeafId,
      role: 'assistant',
      authorName: modelId,
      modelId,
      content: '',
      isStreaming: true,
      compareGroupId,
      isDemo: useDemoStream,
    });

  // Notify clients stream has started
  roomManager.broadcastToRoom(roomId, {
    type: 'STREAM_START',
    messageId: assistantMsg.id,
    modelId,
    compareGroupId,
    generatingBy: options.authorName,
  });

  if (useDemoStream) {
    return streamDemoResponse({
      roomId,
      messageId: assistantMsg.id,
      modelId,
      promptText,
      contextPromptText,
      systemPrompt,
      abortSignal,
    });
  }

  const { apiKey, provider } = credentials as LlmCredentials;
  const providerLabel = PROVIDER_LABELS[provider];

  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'http://localhost:3000';
    headers['X-Title'] = 'CoPrompt Workbench';
  }

  let accumulatedContent = '';
  let reportedUsage: TokenUsage | undefined;
  // Guards the assistant placeholder: exactly one terminal event, or clients keep
  // rendering "Thinking..." for a message no stream is writing to any more.
  let settled = false;

  const settle = (content: string, recordUsage = true) => {
    if (settled) return;
    settled = true;
    const usage = recordUsage
      ? reportedUsage ?? estimateUsage(contextPromptText, content)
      : undefined;
    roomManager.updateMessageContent(roomId, assistantMsg.id, content, false);
    if (usage) roomManager.updateMessageUsage(roomId, assistantMsg.id, usage);
    roomManager.broadcastToRoom(roomId, {
      type: 'STREAM_END',
      messageId: assistantMsg.id,
      fullContent: content,
      usage,
      isDemo: false,
    });
  };

  const settleWithError = (errorMsg: string) => {
    if (settled) return;
    settled = true;
    const content = accumulatedContent.trim()
      ? `${accumulatedContent}\n\n⚠️ ${errorMsg}`
      : `⚠️ ${errorMsg}`;
    roomManager.updateMessageContent(roomId, assistantMsg.id, content, false);
    roomManager.broadcastToRoom(roomId, {
      type: 'STREAM_ERROR',
      messageId: assistantMsg.id,
      error: errorMsg,
    });
  };

  // Stop Generation / Clear abort through this controller, and the connect phase gets a
  // deadline so an unresponsive provider cannot hold the room lock indefinitely.
  const requestController = new AbortController();
  let headersTimedOut = false;
  const headersTimer = setTimeout(() => {
    headersTimedOut = true;
    requestController.abort();
  }, RESPONSE_TIMEOUT_MS);
  const forwardAbort = () => requestController.abort();
  if (abortSignal?.aborted) requestController.abort();
  else abortSignal?.addEventListener('abort', forwardAbort, { once: true });

  const requestCompletion = () =>
    fetch(PROVIDER_ENDPOINTS[provider], {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: toProviderModelId(modelId, provider),
        messages: contextMessages,
        temperature,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: requestController.signal,
    });

  let response: Response;
  try {
    response = await requestCompletion();

    // Providers (notably Google) return transient 429/503 under load; retry once before surfacing an error.
    if (
      (response.status === 429 || response.status === 503) &&
      !requestController.signal.aborted
    ) {
      await sleep(900);
      if (!requestController.signal.aborted) {
        response = await requestCompletion();
      }
    }
  } catch (err: any) {
    // Stopping (or timing out) before the first byte used to leave the placeholder
    // streaming forever, because this rejection escaped the read loop's try/finally.
    if (headersTimedOut) {
      settleWithError(
        `${providerLabel} did not respond within ${RESPONSE_TIMEOUT_MS / 1000}s. The room is unlocked — run the prompt again.`
      );
    } else if (abortSignal?.aborted || err?.name === 'AbortError') {
      console.log(`[LLMStreamer] Stream aborted before first byte for ${assistantMsg.id}`);
      settle(INTERRUPTED_EMPTY_TEXT, false);
    } else {
      console.error(`[LLMStreamer] Request failed:`, err);
      settleWithError(err?.message || `Could not reach ${providerLabel}`);
    }
    return accumulatedContent;
  } finally {
    // Headers are in (or the attempt failed): the connect deadline no longer applies,
    // but the forwarded Stop still tears down a live body.
    clearTimeout(headersTimer);
  }

  if (!response.ok) {
    const errorBody = await response.text().catch(() => '');
    let errorMsg = `${providerLabel} API error (${response.status}): ${response.statusText}`;
    try {
      const parsed = JSON.parse(errorBody);
      // Google's OpenAI-compatible endpoint wraps errors in a single-element array.
      const errorDetail = Array.isArray(parsed) ? parsed[0]?.error : parsed?.error;
      if (errorDetail?.message) {
        errorMsg = `${providerLabel}: ${errorDetail.message}`;
      } else if (errorBody) {
        errorMsg += ` - ${errorBody.slice(0, 300)}`;
      }
    } catch {
      if (errorBody) errorMsg += ` - ${errorBody}`;
    }
    roomManager.updateMessageContent(roomId, assistantMsg.id, `⚠️ Error: ${errorMsg}`, false);
    roomManager.broadcastToRoom(roomId, {
      type: 'STREAM_ERROR',
      messageId: assistantMsg.id,
      error: errorMsg,
    });
    settled = true;
    throw new Error(errorMsg);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    settleWithError('ReadableStream not supported by response');
    return accumulatedContent;
  }

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let streamDone = false;
  let lastPersistAt = 0;

  try {
    while (true) {
      if (abortSignal?.aborted) {
        break;
      }

      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith(':')) continue;

        if (trimmed === 'data: [DONE]') {
          streamDone = true;
          break;
        }

        if (trimmed.startsWith('data: ')) {
          const jsonStr = trimmed.slice(6);
          try {
            const data = JSON.parse(jsonStr);

            if (data.usage) {
              const promptTokens = data.usage.prompt_tokens ?? 0;
              const completionTokens = data.usage.completion_tokens ?? 0;
              reportedUsage = {
                promptTokens,
                completionTokens,
                totalTokens: data.usage.total_tokens ?? promptTokens + completionTokens,
              };
            }

            const delta = data.choices?.[0]?.delta?.content || '';
            if (delta) {
              accumulatedContent += delta;
              roomManager.broadcastToRoom(roomId, {
                type: 'STREAM_CHUNK',
                messageId: assistantMsg.id,
                chunk: delta,
              });

              // Persist partial content so an interrupted stream is not lost on restart.
              const now = Date.now();
              if (now - lastPersistAt > 750) {
                lastPersistAt = now;
                roomManager.updateMessageContent(roomId, assistantMsg.id, accumulatedContent, true);
              }
            }
          } catch {
            // Partial JSON chunk, will be resolved with subsequent data
          }
        }
      }

      if (streamDone) break;
    }
  } catch (err: any) {
    if (err.name === 'AbortError' || abortSignal?.aborted) {
      console.log(`[LLMStreamer] Stream aborted for ${assistantMsg.id}`);
    } else {
      console.error(`[LLMStreamer] Stream read error:`, err);
      settleWithError(err.message || 'Stream connection interrupted');
    }
  } finally {
    // A stop before the first token still has to end the placeholder, otherwise the
    // "Thinking..." card lives on for the whole room — and on disk — forever.
    const content = accumulatedContent.trim() ? accumulatedContent : INTERRUPTED_EMPTY_TEXT;
    settle(content, accumulatedContent.trim().length > 0);
  }

  return accumulatedContent;
}
