'use client';

import React, { useState, useMemo } from 'react';
import {
  MessageSquare,
  Check,
  RotateCcw,
  Reply,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import { MarginComment, Participant } from '@/types/room';

interface MarginCommentsProps {
  messageId: string;
  comments: MarginComment[];
  currentParticipant: Participant | null;
  onAddComment: (
    messageId: string,
    text: string,
    quotedText?: string,
    parentCommentId?: string | null
  ) => void;
  onResolveComment: (commentId: string, resolved?: boolean) => void;
}

interface CommentThread {
  root: MarginComment;
  replies: MarginComment[];
}

export function MarginComments({
  messageId,
  comments,
  currentParticipant,
  onAddComment,
  onResolveComment,
}: MarginCommentsProps) {
  const [isOpen, setIsOpen] = useState(comments.length > 0);
  const [showResolved, setShowResolved] = useState(false);
  const [newThreadText, setNewThreadText] = useState('');
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyTexts, setReplyTexts] = useState<Record<string, string>>({});

  // Group flat comments into parent threads + chronological replies
  const { activeThreads, resolvedThreads } = useMemo(() => {
    const byId = new Map<string, MarginComment>();
    for (const c of comments) {
      byId.set(c.id, c);
    }

    const roots: MarginComment[] = [];
    const repliesMap = new Map<string, MarginComment[]>();

    for (const c of comments) {
      if (c.parentCommentId && byId.has(c.parentCommentId)) {
        const list = repliesMap.get(c.parentCommentId) || [];
        list.push(c);
        repliesMap.set(c.parentCommentId, list);
      } else {
        roots.push(c);
      }
    }

    const threads: CommentThread[] = roots
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((root) => ({
        root,
        replies: (repliesMap.get(root.id) || []).sort((a, b) => a.createdAt - b.createdAt),
      }));

    return {
      activeThreads: threads.filter((t) => !t.root.resolved),
      resolvedThreads: threads.filter((t) => t.root.resolved),
    };
  }, [comments]);

  const handleNewThreadSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newThreadText.trim()) return;
    onAddComment(messageId, newThreadText.trim(), undefined, null);
    setNewThreadText('');
    setIsOpen(true);
  };

  const handleReplySubmit = (e: React.FormEvent, threadId: string) => {
    e.preventDefault();
    const text = (replyTexts[threadId] || '').trim();
    if (!text) return;
    onAddComment(messageId, text, undefined, threadId);
    setReplyTexts((prev) => ({ ...prev, [threadId]: '' }));
    setReplyingToId(null);
  };

  const renderThread = (thread: CommentThread, isResolvedView: boolean) => {
    const { root, replies } = thread;
    const isReplying = replyingToId === root.id;
    const replyVal = replyTexts[root.id] || '';

    return (
      <div
        key={root.id}
        className={`rounded-xl border p-2.5 text-xs transition ${
          isResolvedView
            ? 'border-dark-700/60 bg-dark-850/50 opacity-80'
            : 'border-amber-500/30 bg-dark-850 shadow-sm'
        }`}
      >
        {/* Thread Root Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              style={{ backgroundColor: root.authorColor }}
              className="h-2.5 w-2.5 shrink-0 rounded-full"
            />
            <span className="font-semibold text-gray-200 truncate">{root.authorName}</span>
            <span className="text-[10px] text-gray-500 shrink-0">
              {new Date(root.createdAt).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
            {isResolvedView && (
              <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-400 border border-emerald-500/20">
                Resolved
              </span>
            )}
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setReplyingToId(isReplying ? null : root.id)}
              className="flex items-center gap-1 text-[11px] text-gray-400 hover:text-amber-300 transition"
              title="Reply to thread"
            >
              <Reply className="h-3 w-3" />
              <span>Reply</span>
            </button>

            <button
              type="button"
              onClick={() => onResolveComment(root.id, !root.resolved)}
              className={`flex items-center gap-1 text-[11px] transition ${
                root.resolved
                  ? 'text-amber-400 hover:text-amber-300'
                  : 'text-gray-400 hover:text-emerald-400'
              }`}
              title={root.resolved ? 'Reopen this thread' : 'Mark thread resolved'}
            >
              {root.resolved ? (
                <>
                  <RotateCcw className="h-3 w-3" />
                  <span>Reopen</span>
                </>
              ) : (
                <>
                  <Check className="h-3 w-3" />
                  <span>Resolve</span>
                </>
              )}
            </button>
          </div>
        </div>

        {root.quotedText && (
          <div className="mt-1.5 border-l-2 border-amber-400/40 pl-2 text-[11px] text-gray-400 italic">
            &ldquo;{root.quotedText}&rdquo;
          </div>
        )}

        <p className="mt-1.5 text-gray-200 leading-relaxed whitespace-pre-wrap">{root.text}</p>

        {/* Nested Thread Replies */}
        {replies.length > 0 && (
          <div className="mt-2.5 ml-2 space-y-2 border-l-2 border-amber-500/25 pl-3">
            {replies.map((reply) => (
              <div key={reply.id} className="space-y-0.5">
                <div className="flex items-center gap-1.5">
                  <span
                    style={{ backgroundColor: reply.authorColor }}
                    className="h-2 w-2 shrink-0 rounded-full"
                  />
                  <span className="font-semibold text-gray-300">{reply.authorName}</span>
                  <span className="text-[10px] text-gray-500">
                    {new Date(reply.createdAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
                <p className="text-gray-300 leading-relaxed whitespace-pre-wrap">{reply.text}</p>
              </div>
            ))}
          </div>
        )}

        {/* Inline Reply Input */}
        {isReplying && (
          <form
            onSubmit={(e) => handleReplySubmit(e, root.id)}
            className="mt-2.5 ml-2 flex items-center gap-2 border-l-2 border-amber-500/40 pl-3"
          >
            <input
              type="text"
              autoFocus
              placeholder={`Reply as ${currentParticipant?.name || 'teammate'}...`}
              value={replyVal}
              onChange={(e) =>
                setReplyTexts((prev) => ({ ...prev, [root.id]: e.target.value }))
              }
              className="flex-1 rounded-lg border border-dark-700 bg-dark-900 px-2.5 py-1 text-xs text-gray-200 placeholder-gray-500 focus:border-amber-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!replyVal.trim()}
              className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-500 disabled:opacity-40 transition"
            >
              Reply
            </button>
          </form>
        )}
      </div>
    );
  };

  return (
    <div className="mt-3 border-t border-dark-750/70 pt-2.5">
      <div className="flex items-center justify-between">
        <button
          type="button"
          onClick={() => setIsOpen(!isOpen)}
          className="flex items-center gap-1.5 text-xs font-medium text-amber-400 hover:text-amber-300 transition"
        >
          <MessageSquare className="h-3.5 w-3.5" />
          <span>
            Margin Threads ({activeThreads.length} active
            {resolvedThreads.length > 0 ? `, ${resolvedThreads.length} resolved` : ''})
          </span>
        </button>
      </div>

      {isOpen && (
        <div className="mt-2.5 space-y-2.5 rounded-xl border border-amber-500/20 bg-amber-500/[0.03] p-3">
          {/* Active Threads */}
          {activeThreads.length > 0 && (
            <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
              {activeThreads.map((thread) => renderThread(thread, false))}
            </div>
          )}

          {/* Collapsible Resolved Threads (Reviveable) */}
          {resolvedThreads.length > 0 && (
            <div className="space-y-2 pt-1">
              <button
                type="button"
                onClick={() => setShowResolved(!showResolved)}
                className="flex items-center gap-1 text-[11px] font-medium text-gray-400 hover:text-gray-200 transition"
              >
                {showResolved ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span>
                  {showResolved ? 'Hide' : 'Show'} {resolvedThreads.length} resolved thread
                  {resolvedThreads.length === 1 ? '' : 's'}
                </span>
              </button>

              {showResolved && (
                <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                  {resolvedThreads.map((thread) => renderThread(thread, true))}
                </div>
              )}
            </div>
          )}

          {/* New Thread Input */}
          <form onSubmit={handleNewThreadSubmit} className="mt-2 flex items-center gap-2">
            <input
              type="text"
              placeholder="Start a new whisper thread (human-only)..."
              value={newThreadText}
              onChange={(e) => setNewThreadText(e.target.value)}
              className="flex-1 rounded-lg border border-dark-700 bg-dark-900 px-3 py-1.5 text-xs text-gray-200 placeholder-gray-500 focus:border-amber-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={!newThreadText.trim()}
              className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-40 transition"
            >
              Post
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
