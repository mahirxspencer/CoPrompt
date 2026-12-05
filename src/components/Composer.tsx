'use client';

import React, { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import {
  Play,
  Square,
  EyeOff,
  Send,
  Sparkles,
  Loader2,
  Coins,
  Keyboard
} from 'lucide-react';
import { TipTapEditor, TipTapEditorHandle } from './TipTapEditor';
import { Participant, MessageNode } from '@/types/room';
import { estimateCostUsd, formatUsd } from '@/lib/pricing';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

interface ComposerProps {
  ydoc: Y.Doc | null;
  provider: WebsocketProvider | null;
  participant: Participant | null;
  isGenerating: boolean;
  generatingBy?: string;
  generatingModel?: string;
  systemPrompt?: string;
  activeBranchMessages?: MessageNode[];
  modelA: string;
  modelB?: string;
  compareMode?: boolean;
  /** Set when the selected model cannot be called with the current key. */
  blockedReason?: string | null;
  onRunPrompt: (text: string, isWhisper: boolean) => void;
  onStopGeneration: () => void;
  onOpenShortcuts?: () => void;
}

export interface ComposerHandle {
  insertText: (text: string) => void;
}

export const Composer = forwardRef<ComposerHandle, ComposerProps>(function Composer(
  {
    ydoc,
    provider,
    participant,
    isGenerating,
    generatingBy,
    generatingModel,
    systemPrompt,
    activeBranchMessages = [],
    modelA,
    modelB,
    compareMode = false,
    blockedReason = null,
    onRunPrompt,
    onStopGeneration,
    onOpenShortcuts,
  },
  ref
) {
  const [isWhisperMode, setIsWhisperMode] = useState(false);
  const [composerLength, setComposerLength] = useState(0);
  const editorRef = useRef<TipTapEditorHandle>(null);

  useImperativeHandle(
    ref,
    () => ({
      insertText: (text: string) => {
        setIsWhisperMode(false);
        editorRef.current?.insertText(text);
      },
    }),
    []
  );

  // Track live text length
  const handleComposerTextChange = (text: string) => {
    setComposerLength(text.length);
  };

  const historyLength = activeBranchMessages
    .filter((m) => m.role !== 'whisper')
    .reduce((acc, m) => acc + (m.content?.length || 0), 0);
  const systemPromptLength = systemPrompt?.length || 0;
  const totalChars = composerLength + historyLength + systemPromptLength;
  const estimatedTokens = Math.max(0, Math.ceil(totalChars / 4));

  const inputCostA = estimateCostUsd(modelA, estimatedTokens, 0);
  const inputCostB = compareMode ? estimateCostUsd(modelB, estimatedTokens, 0) : null;
  // Comparing a model with itself produces two identical cards for double the spend.
  const compareConflict = compareMode && Boolean(modelB) && modelA === modelB;

  const handleTrigger = () => {
    if (isGenerating) {
      onStopGeneration();
      return;
    }

    // Whisper messages stay human-only, so they are still allowed.
    if (!isWhisperMode && (blockedReason || compareConflict)) return;

    const text = editorRef.current?.getText()?.trim();
    if (!text) return;

    onRunPrompt(text, isWhisperMode);
    editorRef.current?.clearContent();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Cmd/Ctrl + Shift + W: Toggle whisper mode
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && (e.key === 'W' || e.key === 'w')) {
      e.preventDefault();
      setIsWhisperMode((prev) => !prev);
      return;
    }

    // Cmd/Ctrl + Enter: Run prompt
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleTrigger();
    }
  };

  const estimateTooltip = [
    'Context Size Breakdown:',
    `• System Instructions: ~${Math.ceil(systemPromptLength / 4)} tokens`,
    `• Active Branch History: ~${Math.ceil(historyLength / 4)} tokens`,
    `• Composer Input: ~${Math.ceil(composerLength / 4)} tokens`,
    '',
    'Approx. input cost at list prices:',
    `• ${modelA}: ${formatUsd(inputCostA)}`,
    ...(compareMode && modelB ? [`• ${modelB}: ${formatUsd(inputCostB)}`] : []),
  ].join('\n');

  return (
    <div className="relative border-t border-dark-750 bg-dark-850 p-4 shadow-lg">
      {/* Concurrency Lock Banner */}
      {isGenerating && (
        <div className="mb-3 flex items-center justify-between rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-4 py-2 text-xs text-indigo-300">
          <div className="flex items-center gap-2">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
            <span>
              <strong>{generatingBy || 'A teammate'}</strong>{' '}
              {generatingModel?.includes(' vs ') ? 'is comparing ' : 'triggered '}
              {(generatingModel || 'AI Model').split(' vs ').map((modelLabel, index) => (
                <React.Fragment key={index}>
                  {index > 0 && <span className="px-1 text-indigo-300/70">vs</span>}
                  <code className="rounded bg-indigo-500/20 px-1 py-0.5 text-indigo-200">
                    {modelLabel}
                  </code>
                </React.Fragment>
              ))}
              ...
            </span>
          </div>

          <button
            onClick={onStopGeneration}
            className="flex items-center gap-1.5 rounded-lg bg-red-600/80 px-3 py-1 text-xs font-semibold text-white hover:bg-red-500 transition"
          >
            <Square className="h-3 w-3 fill-current" />
            <span>Stop Generation</span>
          </button>
        </div>
      )}

      {/* Blocked model notice */}
      {!isGenerating && blockedReason && !isWhisperMode && (
        <div className="mb-3 flex items-start justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-300">
          <span>{blockedReason} Pick a Gemini model in the sidebar, or switch to Whisper.</span>
        </div>
      )}

      {/* Same-model compare notice */}
      {!isGenerating && compareConflict && !isWhisperMode && (
        <div className="mb-3 flex items-start justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] leading-relaxed text-amber-300">
          <span>
            Compare mode has the same model on both sides ({modelA}), which only doubles the
            cost. Pick a different model in the sidebar, or turn compare mode off.
          </span>
        </div>
      )}

      {/* Editor Container */}
      <div
        className={`rounded-2xl border transition-all duration-200 p-3 ${
          isWhisperMode
            ? 'border-dashed border-amber-500/50 bg-amber-500/[0.04]'
            : 'border-dark-700 bg-dark-900 focus-within:border-indigo-500'
        }`}
      >
        <div className="min-h-[50px] max-h-[160px] overflow-y-auto">
          <TipTapEditor
            ref={editorRef}
            ydoc={ydoc}
            provider={provider}
            fieldName="composer"
            placeholder={
              isWhisperMode
                ? 'Type human-only whisper message (never sent to the LLM)...'
                : 'Co-draft the next prompt with live multi-cursors (Cmd+Enter to run)...'
            }
            participant={participant}
            onKeyDown={handleKeyDown}
            onTextChange={handleComposerTextChange}
          />
        </div>

        {/* Bottom Toolbar inside Composer box */}
        <div className="mt-2.5 flex items-center justify-between border-t border-dark-750/50 pt-2 text-xs">
          {/* Mode toggle pills & Token Estimator */}
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-1 rounded-lg border border-dark-700 bg-dark-850 p-0.5">
              <button
                type="button"
                onClick={() => setIsWhisperMode(false)}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  !isWhisperMode
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                <Sparkles className="h-3 w-3" />
                <span>Send to AI</span>
              </button>

              <button
                type="button"
                onClick={() => setIsWhisperMode(true)}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  isWhisperMode
                    ? 'bg-amber-600 text-white shadow-sm'
                    : 'text-gray-400 hover:text-white'
                }`}
              >
                <EyeOff className="h-3 w-3" />
                <span>Whisper (Human Only)</span>
              </button>
            </div>

            {/* Live Token & Input Cost Estimator */}
            {!isWhisperMode && (
              <div
                title={estimateTooltip}
                className="hidden lg:flex items-center gap-1.5 rounded-md border border-dark-750 bg-dark-850 px-2 py-1 text-[11px] text-gray-400 font-mono cursor-help hover:border-dark-600 transition"
              >
                <Coins className="h-3 w-3 text-amber-400/80" />
                <span>~{estimatedTokens.toLocaleString()} tokens</span>
                {inputCostA !== null && (
                  <>
                    <span className="text-gray-600">·</span>
                    <span className="text-emerald-400/80">
                      ≈{formatUsd(inputCostA)}
                      {compareMode && inputCostB !== null ? ` + ${formatUsd(inputCostB)}` : ''} in
                    </span>
                  </>
                )}
              </div>
            )}
          </div>

          {/* Action Button & Shortcuts */}
          <div className="flex items-center gap-3">
            {onOpenShortcuts && (
              <button
                type="button"
                onClick={onOpenShortcuts}
                className="hidden sm:flex items-center gap-1 rounded-md border border-dark-750 bg-dark-850 px-2 py-1 text-[11px] text-gray-400 hover:border-dark-650 hover:text-white transition"
                title="Keyboard Shortcuts (?)"
              >
                <Keyboard className="h-3 w-3" />
                <span>Shortcuts</span>
              </button>
            )}

            <div className="hidden sm:flex items-center gap-1.5 text-[11px] text-gray-500">
              <kbd className="rounded border border-dark-700 bg-dark-800 px-1 py-0.5 font-mono text-[10px]">
                ⌘/Ctrl + Enter
              </kbd>
              <span>to run</span>
            </div>

            {isGenerating ? (
              <button
                type="button"
                onClick={onStopGeneration}
                className="flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-semibold text-white hover:bg-red-500 active:scale-95 transition shadow-lg shadow-red-600/30"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>Stop</span>
              </button>
            ) : isWhisperMode ? (
              <button
                type="button"
                onClick={handleTrigger}
                className="flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-500 active:scale-95 transition shadow-lg shadow-amber-600/30"
              >
                <Send className="h-3.5 w-3.5" />
                <span>Send Whisper</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={handleTrigger}
                disabled={Boolean(blockedReason || compareConflict)}
                title={
                  blockedReason ||
                  (compareConflict ? 'Model A and Model B are the same model' : undefined)
                }
                className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 active:scale-95 transition shadow-lg shadow-indigo-600/30 disabled:cursor-not-allowed disabled:bg-indigo-600/50 disabled:shadow-none disabled:hover:bg-indigo-600/50 disabled:active:scale-100"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                <span>Run</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
