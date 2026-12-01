'use client';

import React, { useRef, useEffect, useState } from 'react';
import {
  GitBranch,
  Sparkles,
  Trash2,
  Users,
  ArrowLeft,
  ArrowDown
} from 'lucide-react';
import { MessageNode, MarginComment, Participant, RoomConfig, LlmProvider } from '@/types/room';
import { getActiveBranchPath, getVisibleBranchMessages, getAllBranchLeaves } from '@/lib/branchUtils';
import { MessageItem } from './MessageItem';
import { CompareItem } from './CompareItem';

interface WorkspaceProps {
  messages: MessageNode[];
  marginComments: MarginComment[];
  config: RoomConfig;
  participants: Participant[];
  currentParticipant: Participant | null;
  viewedLeafId: string | null;
  isFollowingShared: boolean;
  onSelectLocalBranch: (leafId: string) => void;
  onSyncBranchToAll: (leafId: string) => void;
  onReturnToSharedBranch: () => void;
  onForkBranch: (messageId: string) => void;
  onAddMarginComment: (
    messageId: string,
    text: string,
    quotedText?: string,
    parentCommentId?: string | null
  ) => void;
  onResolveMarginComment: (commentId: string, resolved?: boolean) => void;
  onRetryMessage: (messageId: string) => void;
  onClearHistory: () => void;
  keyProvider?: LlmProvider | null;
}

export function Workspace({
  messages,
  marginComments,
  config,
  participants,
  currentParticipant,
  viewedLeafId,
  isFollowingShared,
  onSelectLocalBranch,
  onSyncBranchToAll,
  onReturnToSharedBranch,
  onForkBranch,
  onAddMarginComment,
  onResolveMarginComment,
  onRetryMessage,
  onClearHistory,
  keyProvider = null,
}: WorkspaceProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const effectiveLeafId = viewedLeafId ?? config.activeLeafId;
  const activeBranch = getVisibleBranchMessages(messages, effectiveLeafId);
  const leaves = getAllBranchLeaves(messages);

  const handleScroll = () => {
    if (!scrollRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
    setShowScrollBottom(scrollHeight - scrollTop - clientHeight > 150);
  };

  const scrollToBottom = () => {
    if (scrollRef.current) {
      scrollRef.current.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' });
    }
  };

  useEffect(() => {
    // Auto-scroll to bottom on new messages
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [activeBranch.length, messages[messages.length - 1]?.content]);

  // Group items by compareGroupId
  const renderedElements: React.ReactNode[] = [];
  const processedCompareGroups = new Set<string>();

  for (let i = 0; i < activeBranch.length; i++) {
    const msg = activeBranch[i];

    if (msg.compareGroupId) {
      if (processedCompareGroups.has(msg.compareGroupId)) continue;
      processedCompareGroups.add(msg.compareGroupId);

      // Find all sibling messages belonging to this compare group
      const comparePair = messages.filter((m) => m.compareGroupId === msg.compareGroupId);

      renderedElements.push(
        <CompareItem
          key={msg.compareGroupId}
          messages={comparePair}
          activeLeafId={effectiveLeafId}
          marginComments={marginComments}
          currentParticipant={currentParticipant}
          onPickWinner={onSyncBranchToAll}
          onForkBranch={onForkBranch}
          onAddMarginComment={onAddMarginComment}
          onResolveMarginComment={onResolveMarginComment}
          onRetryMessage={onRetryMessage}
          keyProvider={keyProvider}
        />
      );
    } else {
      const msgComments = marginComments.filter((c) => c.messageId === msg.id);
      renderedElements.push(
        <MessageItem
          key={msg.id}
          message={msg}
          marginComments={msgComments}
          currentParticipant={currentParticipant}
          onForkBranch={onForkBranch}
          onAddMarginComment={onAddMarginComment}
          onResolveMarginComment={onResolveMarginComment}
          onRetryMessage={onRetryMessage}
          keyProvider={keyProvider}
        />
      );
    }
  }

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-dark-900">
      {/* Branch Breadcrumb & Switcher Bar */}
      <div className="flex items-center justify-between border-b border-dark-800 bg-dark-850/60 px-4 py-2 text-xs">
        <div className="flex items-center gap-2 overflow-x-auto">
          <div className="flex items-center gap-1.5 text-gray-400 font-medium shrink-0">
            <GitBranch className="h-3.5 w-3.5 text-indigo-400" />
            <span>Branches ({leaves.length || 1}):</span>
          </div>

          {leaves.map((leaf, index) => {
            const isViewed =
              effectiveLeafId === leaf.id || (!effectiveLeafId && index === leaves.length - 1);
            const isSharedHead =
              config.activeLeafId === leaf.id || (!config.activeLeafId && index === leaves.length - 1);

            // Show colored indicator dots for teammates currently looking at this branch
            const viewersHere = participants.filter((p) => {
              const theirLeaf = p.viewedLeafId ?? config.activeLeafId;
              return theirLeaf === leaf.id || (!theirLeaf && index === leaves.length - 1);
            });

            return (
              <button
                key={leaf.id}
                onClick={() => onSelectLocalBranch(leaf.id)}
                className={`flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-mono transition shrink-0 ${
                  isViewed
                    ? 'bg-indigo-600/20 text-indigo-300 border border-indigo-500/40 font-semibold'
                    : 'bg-dark-800 text-gray-400 hover:bg-dark-750 hover:text-gray-200'
                }`}
                title={`View Branch #${index + 1} locally (${leaf.authorName}: ${leaf.content.slice(0, 30)}...)`}
              >
                <span>Branch #{index + 1}</span>
                {isSharedHead && (
                  <span
                    className="rounded bg-emerald-500/15 px-1 py-0.2 text-[9px] font-sans font-semibold text-emerald-400 border border-emerald-500/20"
                    title="Shared room head"
                  >
                    Room
                  </span>
                )}
                {viewersHere.length > 0 && (
                  <span className="flex items-center -space-x-1 ml-0.5">
                    {viewersHere.map((v) => (
                      <span
                        key={v.clientId}
                        style={{ backgroundColor: v.color }}
                        title={`${v.name} is viewing this branch`}
                        className="h-2 w-2 rounded-full ring-1 ring-dark-900"
                      />
                    ))}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {messages.length > 0 && (
          <button
            onClick={() => {
              if (confirm('Clear all conversation history in this room?')) {
                onClearHistory();
              }
            }}
            className="flex items-center gap-1 text-[11px] text-gray-500 hover:text-red-400 transition shrink-0 ml-2"
            title="Clear all messages in room"
          >
            <Trash2 className="h-3 w-3" />
            <span className="hidden sm:inline">Clear</span>
          </button>
        )}
      </div>

      {/* Local View / Fork Banner */}
      {!isFollowingShared && effectiveLeafId && (
        <div className="flex items-center justify-between border-b border-indigo-500/20 bg-indigo-500/10 px-4 py-1.5 text-xs text-indigo-200">
          <span>
            Viewing local branch/fork point (teammates stay on their own view; running a prompt here creates a new branch).
          </span>
          <div className="flex items-center gap-2 shrink-0 ml-3">
            <button
              onClick={() => onSyncBranchToAll(effectiveLeafId)}
              className="flex items-center gap-1 rounded-md bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 transition"
              title="Move everyone following the room head to this branch"
            >
              <Users className="h-3 w-3" />
              <span>Sync Everyone Here</span>
            </button>
            {config.activeLeafId && (
              <button
                onClick={onReturnToSharedBranch}
                className="flex items-center gap-1 rounded-md border border-indigo-400/30 bg-dark-900/60 px-2.5 py-1 text-[11px] text-indigo-200 hover:bg-dark-800 transition"
              >
                <ArrowLeft className="h-3 w-3" />
                <span>Back to Room Head</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Conversation Thread */}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="relative flex-1 overflow-y-auto p-4 sm:p-6 space-y-4"
      >
        {messages.length === 0 ? (
          <div className="flex flex-col items-center justify-center h-full text-center space-y-3 py-16">
            <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-indigo-600/10 border border-indigo-500/20 text-indigo-400">
              <Sparkles className="h-6 w-6" />
            </div>
            <h4 className="text-base font-semibold text-gray-200">Empty Workbench</h4>
            <p className="max-w-md text-xs text-gray-400 leading-relaxed">
              Collaboratively draft a prompt below with your team. Multi-cursor typing is active! Click <strong>Run</strong> or press <strong>Cmd/Ctrl + Enter</strong> to stream from OpenRouter.
            </p>
          </div>
        ) : (
          renderedElements
        )}

        {/* Floating Jump to Latest Button */}
        {showScrollBottom && (
          <button
            onClick={scrollToBottom}
            className="sticky bottom-2 left-1/2 -translate-x-1/2 flex items-center gap-1.5 rounded-full border border-dark-650 bg-dark-800/95 px-3 py-1.5 text-xs font-semibold text-white shadow-2xl backdrop-blur-md hover:bg-dark-750 hover:border-indigo-500 transition animate-in fade-in z-20"
          >
            <ArrowDown className="h-3.5 w-3.5 text-indigo-400" />
            <span>Jump to Latest</span>
          </button>
        )}
      </div>
    </div>
  );
}
