'use client';

import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Trophy,
  Copy,
  Check,
  Bot,
  Sparkles,
  GitFork,
  CheckCircle2,
  RotateCcw,
  Scissors,
  Trash2
} from 'lucide-react';
import {
  MessageNode,
  MarginComment,
  Participant,
  LlmProvider,
  DeleteMode
} from '@/types/room';
import { MarginComments } from './MarginComments';
import { CodeBlock } from './CodeBlock';
import { estimateCostUsd, formatTokens, formatUsd } from '@/lib/pricing';
import { isModelBlockedForProvider, providerLabel } from '@/lib/providers';

interface CompareItemProps {
  messages: MessageNode[];
  /** The shared room head; the local view can sit on a different branch. */
  roomHeadId: string | null;
  /** The tip this browser is inspecting, shown as a separate "Your view" cue. */
  viewLeafId?: string | null;
  /** node id -> number of messages a delete would remove */
  subtreeSizes?: Record<string, number>;
  /** The response in this compare group someone explicitly picked, if any. */
  pickedMessageId?: string | null;
  marginComments: MarginComment[];
  currentParticipant: Participant | null;
  onDeleteMessage: (messageId: string, mode?: DeleteMode) => void;
  onPickWinner: (messageId: string) => void;
  onForkBranch: (messageId: string) => void;
  onAddMarginComment: (
    messageId: string,
    text: string,
    quotedText?: string,
    parentCommentId?: string | null
  ) => void;
  onResolveMarginComment: (commentId: string, resolved?: boolean) => void;
  onRetryMessage: (messageId: string) => void;
  keyProvider?: LlmProvider | null;
}

export function CompareItem({
  messages,
  roomHeadId,
  viewLeafId = null,
  subtreeSizes,
  pickedMessageId = null,
  marginComments,
  currentParticipant,
  onDeleteMessage,
  onPickWinner,
  onForkBranch,
  onAddMarginComment,
  onResolveMarginComment,
  onRetryMessage,
  keyProvider = null,
}: CompareItemProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const handleCopy = (id: string, content: string) => {
    navigator.clipboard.writeText(content);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2 text-xs font-semibold text-violet-400">
        <Sparkles className="h-4 w-4" />
        <span>Side-by-Side Model Comparison</span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {messages.map((msg, index) => {
          // The room head lands on whichever response arrived first; that is a
          // continuation point, not a choice. Only an explicit pick is a winner.
          // It must come from config.activeLeafId: while this browser inspects another
          // branch, the head is still where teammates continue from.
          const isRoomHead = roomHeadId === msg.id;
          const isPicked = pickedMessageId === msg.id;
          const isYourView = !isPicked && !isRoomHead && viewLeafId === msg.id;
          const retryBlocked = isModelBlockedForProvider(msg.modelId, keyProvider);
          const comments = marginComments.filter((c) => c.messageId === msg.id);
          const subtreeSize = subtreeSizes?.[msg.id] ?? 1;
          const removedAfter = Math.max(0, subtreeSize - 1);
          const deleteConfirm =
            removedAfter > 0
              ? `Delete this response and the ${removedAfter} message${
                  removedAfter === 1 ? '' : 's'
                } after it? The other model's response stays. This cannot be undone.`
              : `Delete this response? The other model's response stays. This cannot be undone.`;
          const removeOnlyConfirm = `Remove only this response? The ${removedAfter} message${
            removedAfter === 1 ? ' stays and attaches' : 's stay and attach'
          } to the prompt above it. This cannot be undone.`;

          return (
            <div
              key={msg.id}
              className={`flex flex-col justify-between rounded-2xl border p-4.5 transition-all duration-200 ${
                isPicked
                  ? 'border-indigo-500 bg-dark-850 ring-2 ring-indigo-500/30'
                  : isRoomHead
                  ? 'border-indigo-500/40 bg-dark-850 ring-1 ring-indigo-500/15'
                  : 'border-dark-750 bg-dark-850/80 hover:border-dark-700'
              }`}
            >
              <div>
                {/* Header */}
                <div className="flex items-center justify-between border-b border-dark-800 pb-2.5">
                  <div className="flex items-center gap-2">
                    <div className="flex h-5 w-5 items-center justify-center rounded-md bg-violet-600/30 text-violet-400">
                      <Bot className="h-3.5 w-3.5" />
                    </div>
                    <div>
                      <span className="font-semibold text-xs text-white">
                        {msg.modelId || `Option ${index + 1}`}
                      </span>
                      {msg.isDemo && (
                        <span className="ml-2 rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-400">
                          Demo
                        </span>
                      )}
                      {isPicked && (
                        <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-400 border border-emerald-500/20">
                          <CheckCircle2 className="h-2.5 w-2.5" />
                          <span>Selected Winner</span>
                        </span>
                      )}
                      {!isPicked && isRoomHead && (
                        <span
                          className="ml-2 inline-flex items-center rounded-full bg-indigo-500/10 px-2 py-0.5 text-[10px] font-semibold text-indigo-300 border border-indigo-500/20"
                          title="New prompts continue from this response until someone picks a winner"
                        >
                          <span>Room head</span>
                        </span>
                      )}
                      {isYourView && (
                        <span
                          className="ml-2 inline-flex items-center rounded-full bg-dark-700 px-2 py-0.5 text-[10px] font-semibold text-gray-300 border border-dark-650"
                          title="You are viewing this branch locally; new prompts still continue from the room head"
                        >
                          <span>Your view</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1">
                    <button
                      onClick={() => handleCopy(msg.id, msg.content)}
                      className="rounded p-1 text-gray-400 hover:bg-dark-700 hover:text-white transition"
                      title="Copy response"
                    >
                      {copiedId === msg.id ? (
                        <Check className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Content */}
                <div className="prose prose-invert max-w-none text-xs text-gray-200 leading-relaxed py-3">
                  {msg.isStreaming && !msg.content ? (
                    <div className="flex items-center gap-2 text-violet-400 animate-pulse text-xs py-2">
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>Streaming response...</span>
                    </div>
                  ) : (
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        code({ node, className, children, ...props }) {
                          return (
                            <CodeBlock className={className}>
                              {children}
                            </CodeBlock>
                          );
                        },
                        pre({ node, children }) {
                          return <>{children}</>;
                        },
                      }}
                    >
                      {msg.content}
                    </ReactMarkdown>
                  )}
                </div>

                {/* Token usage & estimated cost */}
                {msg.usage && (
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 border-t border-dark-800 pt-2 font-mono text-[10px] text-gray-500">
                    <span>{formatTokens(msg.usage.promptTokens)} in</span>
                    <span>·</span>
                    <span>{formatTokens(msg.usage.completionTokens)} out</span>
                    <span>·</span>
                    <span className="text-emerald-500/80">
                      {formatUsd(estimateCostUsd(msg.modelId, msg.usage.promptTokens, msg.usage.completionTokens))}
                    </span>
                    {msg.isDemo && <span className="ml-auto text-amber-500/70">not billed</span>}
                  </div>
                )}
              </div>

              {/* Bottom Actions */}
              <div className="mt-4 border-t border-dark-800 pt-3 flex items-center justify-between">
                <button
                  onClick={() => onPickWinner(msg.id)}
                  disabled={isPicked}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
                    isPicked
                      ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 cursor-default'
                      : 'bg-indigo-600 text-white hover:bg-indigo-500 active:scale-95 shadow-md shadow-indigo-600/20'
                  }`}
                >
                  <Trophy className="h-3.5 w-3.5" />
                  <span>{isPicked ? 'Selected Winner' : 'Pick Winner / Continue'}</span>
                </button>

                <div className="flex items-center gap-1">
                  {!msg.isStreaming && msg.content.startsWith('⚠️') && (
                    <button
                      onClick={() => onRetryMessage(msg.id)}
                      disabled={retryBlocked}
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-red-300 hover:bg-dark-750 hover:text-red-200 transition disabled:cursor-not-allowed disabled:text-gray-500 disabled:hover:bg-transparent"
                      title={
                        retryBlocked
                          ? `${providerLabel(keyProvider!)} keys can only call Gemini models`
                          : 'Regenerate this response with the same model'
                      }
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Retry</span>
                    </button>
                  )}
                  <button
                    onClick={() => onForkBranch(msg.id)}
                    className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-750 hover:text-indigo-300 transition"
                    title="Fork branch locally"
                  >
                    <GitFork className="h-3 w-3" />
                    <span>Fork</span>
                  </button>
                  {removedAfter > 0 && (
                    <button
                      onClick={() => {
                        if (confirm(removeOnlyConfirm)) onDeleteMessage(msg.id, 'node');
                      }}
                      className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-750 hover:text-amber-300 transition"
                      aria-label="Remove only this response"
                      title={`Remove only this response and keep the ${removedAfter} message${
                        removedAfter === 1 ? '' : 's'
                      } below it`}
                    >
                      <Scissors className="h-3 w-3" />
                    </button>
                  )}
                  <button
                    onClick={() => {
                      if (confirm(deleteConfirm)) onDeleteMessage(msg.id);
                    }}
                    className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-750 hover:text-red-300 transition"
                    aria-label="Delete this response"
                    title="Delete this response and everything after it in its branch"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              </div>

              {/* Margin comments for this compare branch */}
              <MarginComments
                messageId={msg.id}
                comments={comments}
                currentParticipant={currentParticipant}
                onAddComment={onAddMarginComment}
                onResolveComment={onResolveMarginComment}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
