'use client';

import React, { useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  GitFork,
  MessageSquarePlus,
  Copy,
  Check,
  Bot,
  EyeOff,
  Sparkles,
  RotateCcw,
  Trash2,
  Scissors
} from 'lucide-react';
import { MessageNode, MarginComment, Participant, LlmProvider, DeleteMode } from '@/types/room';
import { MarginComments } from './MarginComments';
import { CodeBlock } from './CodeBlock';
import { estimateCostUsd, formatTokens, formatUsd } from '@/lib/pricing';
import { isModelBlockedForProvider, providerLabel } from '@/lib/providers';

interface MessageItemProps {
  message: MessageNode;
  marginComments: MarginComment[];
  currentParticipant: Participant | null;
  onForkBranch: (messageId: string) => void;
  onAddMarginComment: (
    messageId: string,
    text: string,
    quotedText?: string,
    parentCommentId?: string | null
  ) => void;
  onResolveMarginComment: (commentId: string, resolved?: boolean) => void;
  onRetryMessage: (messageId: string) => void;
  onDeleteMessage: (messageId: string, mode?: DeleteMode) => void;
  /** The node plus every descendant a delete would remove; used in the confirmation. */
  subtreeSize?: number;
  keyProvider?: LlmProvider | null;
}

export function MessageItem({
  message,
  marginComments,
  currentParticipant,
  onForkBranch,
  onAddMarginComment,
  onResolveMarginComment,
  onRetryMessage,
  onDeleteMessage,
  subtreeSize = 1,
  keyProvider = null,
}: MessageItemProps) {
  const [copied, setCopied] = useState(false);
  const [showAddComment, setShowAddComment] = useState(false);
  const [commentInput, setCommentInput] = useState('');

  const retryBlocked = isModelBlockedForProvider(message.modelId, keyProvider);

  const handleCopy = () => {
    navigator.clipboard.writeText(message.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const isWhisper = message.role === 'whisper';
  const isAssistant = message.role === 'assistant';
  const authorLabel = message.authorName || 'Teammate';

  // Deletion prunes downward, so say up front how much of the branch goes with it.
  const removedAfter = Math.max(0, subtreeSize - 1);
  const deleteLabel = isWhisper ? 'whisper' : message.role === 'user' ? 'turn' : 'reply';
  const deleteConfirm = isWhisper
    ? 'Delete this whisper? This cannot be undone.'
    : removedAfter > 0
    ? `Delete this ${deleteLabel} and the ${removedAfter} message${removedAfter === 1 ? '' : 's'} after it? This cannot be undone.`
    : `Delete this ${deleteLabel}? This cannot be undone.`;
  // Spliced children land on the parent; a root has none, so they become the new start.
  const spliceTarget = message.parentId
    ? removedAfter === 1
      ? 'attaches to the message above it'
      : 'attach to the message above it'
    : removedAfter === 1
    ? 'becomes the start of this conversation'
    : 'become the start of this conversation';
  const removeOnlyConfirm = `Remove only this ${deleteLabel}? The ${removedAfter} message${
    removedAfter === 1 ? ' stays' : 's stay'
  } and ${spliceTarget}. Comments on this ${deleteLabel} are deleted.`;

  return (
    <div
      className={`group relative rounded-2xl border p-4.5 transition-all duration-150 ${
        isWhisper
          ? 'border-dashed border-amber-500/40 bg-amber-500/[0.04]'
          : isAssistant
          ? 'border-dark-750 bg-dark-850 shadow-sm'
          : 'border-dark-700 bg-dark-800'
      }`}
    >
      {/* Header bar */}
      <div className="flex items-center justify-between pb-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          {isWhisper ? (
            <>
              <div className="flex items-center gap-1.5">
                <div
                  style={{ backgroundColor: message.authorColor || '#f59e0b' }}
                  className="flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white"
                >
                  {authorLabel.charAt(0).toUpperCase()}
                </div>
                <span className="font-semibold text-xs text-amber-200">{authorLabel}</span>
              </div>
              <div className="flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] font-semibold text-amber-400">
                <EyeOff className="h-3 w-3" />
                <span>Whisper • Hidden from AI</span>
              </div>
            </>
          ) : isAssistant ? (
            <div className="flex items-center gap-1.5">
              <div className="flex h-5 w-5 items-center justify-center rounded-md bg-indigo-600/30 text-indigo-400">
                <Bot className="h-3.5 w-3.5" />
              </div>
              <span className="font-semibold text-xs text-indigo-300">
                {message.modelId || 'Assistant'}
              </span>
              {message.isDemo && (
                <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-amber-400">
                  Demo
                </span>
              )}
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <div
                style={{ backgroundColor: message.authorColor || '#6366f1' }}
                className="flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold text-white"
              >
                {authorLabel.charAt(0).toUpperCase()}
              </div>
              <span className="font-semibold text-xs text-gray-200">{authorLabel}</span>
            </div>
          )}

          <span className="text-[11px] text-gray-500">
            {new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
          </span>
        </div>

        {/* Hover Action Bar (also revealed for keyboard focus and on touch devices) */}
        <div className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100 flex items-center gap-1 transition-opacity">
          <button
            onClick={handleCopy}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-700 hover:text-white transition"
            title="Copy message content"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          </button>

          {isAssistant && !message.isStreaming && message.content.startsWith('⚠️') && (
            <button
              onClick={() => onRetryMessage(message.id)}
              disabled={retryBlocked}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-red-300 hover:bg-dark-700 hover:text-red-200 transition disabled:cursor-not-allowed disabled:text-gray-500 disabled:hover:bg-transparent"
              title={
                retryBlocked
                  ? `${providerLabel(keyProvider!)} keys can only call Gemini models`
                  : 'Regenerate this response with the same model'
              }
            >
              <RotateCcw className="h-3 w-3" />
              <span className="hidden sm:inline">Retry</span>
            </button>
          )}

          {!isWhisper && (
            <button
              onClick={() => onForkBranch(message.id)}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-700 hover:text-indigo-300 transition"
              title="Fork alternative branch locally from this message"
            >
              <GitFork className="h-3 w-3" />
              <span className="hidden sm:inline">Fork</span>
            </button>
          )}

          <button
            onClick={() => setShowAddComment(!showAddComment)}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-700 hover:text-amber-300 transition"
            title="Start margin comment thread"
          >
            <MessageSquarePlus className="h-3 w-3" />
            <span className="hidden sm:inline">Comment</span>
          </button>

          {removedAfter > 0 && (
            <button
              onClick={() => {
                if (confirm(removeOnlyConfirm)) onDeleteMessage(message.id, 'node');
              }}
              className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-700 hover:text-amber-300 transition"
              title={`Remove only this ${deleteLabel} and keep the ${removedAfter} message${
                removedAfter === 1 ? '' : 's'
              } below it`}
            >
              <Scissors className="h-3 w-3" />
              <span className="hidden sm:inline">Only</span>
            </button>
          )}

          <button
            onClick={() => {
              if (confirm(deleteConfirm)) onDeleteMessage(message.id);
            }}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-gray-400 hover:bg-dark-700 hover:text-red-300 transition"
            title={
              isWhisper
                ? 'Delete this whisper'
                : 'Delete this message and everything after it in this branch'
            }
          >
            <Trash2 className="h-3 w-3" />
            <span className="hidden sm:inline">Delete</span>
          </button>
        </div>
      </div>

      {/* Message Content */}
      <div className="prose prose-invert max-w-none text-sm text-gray-200 leading-relaxed">
        {message.isStreaming && !message.content ? (
          <div className="flex items-center gap-2 py-2 text-indigo-400 animate-pulse text-xs">
            <Sparkles className="h-3.5 w-3.5" />
            <span>Thinking...</span>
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
            {message.content}
          </ReactMarkdown>
        )}
      </div>

      {/* Token usage & estimated cost */}
      {message.usage && (
        <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-dark-800 pt-2 font-mono text-[10px] text-gray-500">
          <span>{formatTokens(message.usage.promptTokens)} in</span>
          <span>·</span>
          <span>{formatTokens(message.usage.completionTokens)} out</span>
          <span>·</span>
          <span className="text-emerald-500/80">
            {formatUsd(
              estimateCostUsd(message.modelId, message.usage.promptTokens, message.usage.completionTokens)
            )}
          </span>
          {message.isDemo && <span className="ml-auto text-amber-500/70">not billed</span>}
        </div>
      )}

      {/* Popover/inline add comment thread form if triggered */}
      {showAddComment && (
        <div className="mt-3 rounded-xl border border-amber-500/30 bg-dark-900 p-3 shadow-lg">
          <div className="text-xs font-semibold text-amber-400 mb-1.5 flex items-center gap-1">
            <MessageSquarePlus className="h-3.5 w-3.5" />
            <span>Start Margin Whisper Thread (Never sent to AI)</span>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              autoFocus
              placeholder="Type note or question for your team..."
              value={commentInput}
              onChange={(e) => setCommentInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && commentInput.trim()) {
                  onAddMarginComment(message.id, commentInput.trim(), undefined, null);
                  setCommentInput('');
                  setShowAddComment(false);
                }
              }}
              className="flex-1 rounded-lg border border-dark-700 bg-dark-850 px-3 py-1.5 text-xs text-gray-200 focus:border-amber-500 focus:outline-none"
            />
            <button
              onClick={() => {
                if (commentInput.trim()) {
                  onAddMarginComment(message.id, commentInput.trim(), undefined, null);
                  setCommentInput('');
                  setShowAddComment(false);
                }
              }}
              className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 transition"
            >
              Post
            </button>
            <button
              onClick={() => setShowAddComment(false)}
              className="rounded-lg px-2 py-1.5 text-xs text-gray-400 hover:text-white"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Margin Comments Threads */}
      {marginComments.length > 0 && (
        <MarginComments
          messageId={message.id}
          comments={marginComments}
          currentParticipant={currentParticipant}
          onAddComment={onAddMarginComment}
          onResolveComment={onResolveMarginComment}
        />
      )}
    </div>
  );
}
