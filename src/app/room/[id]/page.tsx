'use client';

import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useParams } from 'next/navigation';
import { Header } from '@/components/Header';
import { Sidebar } from '@/components/Sidebar';
import { Workspace } from '@/components/Workspace';
import { Composer, ComposerHandle } from '@/components/Composer';
import { SettingsModal } from '@/components/SettingsModal';
import { ShortcutsModal } from '@/components/ShortcutsModal';
import { useYjsDoc } from '@/hooks/useYjsDoc';
import { useCoPromptRoom } from '@/hooks/useCoPromptRoom';
import { Participant, ApiProviderChoice } from '@/types/room';
import { getRandomFunName, getRandomParticipantColor, generateShortId } from '@/lib/colors';
import { decodeRoomId } from '@/lib/roomPath';
import {
  incompatibleModelReason,
  isModelBlockedForProvider,
  resolveKeyProvider,
} from '@/lib/providers';

export default function RoomPage() {
  const params = useParams();
  // `useParams` keeps a `%2F` encoded; decode it so `/room/a%2Fb` is room `a/b`.
  const roomId = decodeRoomId((params?.id as string) || 'default');

  const [participant, setParticipant] = useState<Participant | null>(null);
  const [apiKey, setApiKey] = useState<string>('');
  const [apiProvider, setApiProvider] = useState<ApiProviderChoice>('auto');
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [systemPromptText, setSystemPromptText] = useState('');
  const composerRef = useRef<ComposerHandle>(null);

  // Initialize or load participant & API key from localStorage
  useEffect(() => {
    let name = sessionStorage.getItem('coprompt_user_name') || localStorage.getItem('coprompt_user_name');
    let color = sessionStorage.getItem('coprompt_user_color') || localStorage.getItem('coprompt_user_color');
    // Per page load, not per browser session: a duplicated tab or a reload must not
    // collide with the socket that is already in the room.
    const clientId = `cli_${generateShortId(8)}`;
    const savedKey = localStorage.getItem('coprompt_api_key') || '';
    const savedProvider = (localStorage.getItem('coprompt_provider') as ApiProviderChoice) || 'auto';

    if (!name) {
      name = getRandomFunName();
      localStorage.setItem('coprompt_user_name', name);
    }
    if (!color) {
      color = getRandomParticipantColor();
      localStorage.setItem('coprompt_user_color', color);
    }
    setParticipant({
      clientId,
      name,
      color,
    });
    setApiKey(savedKey);
    setApiProvider(savedProvider);
  }, []);

  // Connect Yjs doc and awareness provider
  const { doc: ydoc, provider: yProvider } = useYjsDoc(roomId, participant);

  // Global keyboard shortcuts (shortcuts modal & escape)
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isInput =
        target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.isContentEditable;

      if ((e.key === '?' && !isInput) || ((e.metaKey || e.ctrlKey) && e.key === '/')) {
        e.preventDefault();
        setIsShortcutsOpen((prev) => !prev);
      }

      if (e.key === 'Escape') {
        setIsSettingsOpen(false);
        setIsShortcutsOpen(false);
      }
    };

    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  // Connect CoPrompt real-time room state
  const {
    config,
    messages,
    marginComments,
    participants,
    isGenerating,
    generatingBy,
    generatingModel,
    viewedLeafId,
    isFollowingShared,
    notice,
    dismissNotice,
    updateConfig,
    sendMessage,
    runPrompt,
    stopGeneration,
    retryMessage,
    addMarginComment,
    resolveMarginComment,
    deleteMessage,
    deleteBranch,
    setActiveLeaf,
    pickWinner,
    setViewedLeaf,
    returnToSharedBranch,
    clearHistory,
  } = useCoPromptRoom(roomId, participant);

  const handleUpdateParticipant = (name: string, color: string) => {
    if (!participant) return;
    const updated: Participant = { ...participant, name, color };
    setParticipant(updated);
    localStorage.setItem('coprompt_user_name', name);
    localStorage.setItem('coprompt_user_color', color);
  };

  const handleSaveApiKey = (key: string, provider: ApiProviderChoice) => {
    setApiKey(key);
    setApiProvider(provider);
    localStorage.setItem('coprompt_api_key', key);
    localStorage.setItem('coprompt_provider', provider);
  };

  const handleRetryMessage = (messageId: string) => {
    // Retry reuses the message's own model, so gate on that rather than the room's.
    const target = messages.find((m) => m.id === messageId);
    if (isModelBlockedForProvider(target?.modelId, keyProvider)) return;
    retryMessage(messageId, apiKey || undefined, systemPromptText, apiProvider);
  };

  const keyProvider = useMemo(
    () => resolveKeyProvider(apiKey, apiProvider),
    [apiKey, apiProvider]
  );
  const blockedReason = useMemo(
    () => incompatibleModelReason(config.modelA, config.modelB, config.compareMode, keyProvider),
    [config.modelA, config.modelB, config.compareMode, keyProvider]
  );

  const handleRunPrompt = (text: string, isWhisper: boolean) => {
    if (isWhisper) {
      sendMessage(text, 'whisper');
      return;
    }
    if (blockedReason) return;
    runPrompt(text, apiKey || undefined, systemPromptText, apiProvider);
  };

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-dark-900">
      {/* Top Header */}
      <Header
        roomId={roomId}
        participants={participants}
        currentParticipant={participant}
        hasApiKey={Boolean(apiKey)}
        onOpenSettings={() => setIsSettingsOpen(true)}
        onOpenShortcuts={() => setIsShortcutsOpen(true)}
        config={{ ...config, activeLeafId: viewedLeafId }}
        messages={messages}
        marginComments={marginComments}
        systemPrompt={systemPromptText}
        isGenerating={isGenerating}
      />

      {/* Main Workspace Area (Sidebar + Center Content) */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left Collapsible Sidebar */}
        <Sidebar
          config={config}
          onUpdateConfig={updateConfig}
          ydoc={ydoc}
          provider={yProvider}
          participant={participant}
          onSystemPromptChange={setSystemPromptText}
          onInsertPrompt={(text) => composerRef.current?.insertText(text)}
          messages={messages}
          hasApiKey={Boolean(apiKey)}
          apiKey={apiKey}
          apiProvider={apiProvider}
        />

        {/* Center Workspace & Bottom Composer */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <Workspace
            messages={messages}
            marginComments={marginComments}
            config={config}
            participants={participants}
            currentParticipant={participant}
            viewedLeafId={viewedLeafId}
            isFollowingShared={isFollowingShared}
            notice={notice}
            onDismissNotice={dismissNotice}
            onSelectLocalBranch={setViewedLeaf}
            onSyncBranchToAll={setActiveLeaf}
            onPickWinner={pickWinner}
            onReturnToSharedBranch={returnToSharedBranch}
            onForkBranch={setViewedLeaf}
            onAddMarginComment={addMarginComment}
            onResolveMarginComment={resolveMarginComment}
            onRetryMessage={handleRetryMessage}
            onDeleteMessage={deleteMessage}
            onDeleteBranch={deleteBranch}
            onClearHistory={clearHistory}
            keyProvider={keyProvider}
          />

          <Composer
            ref={composerRef}
            ydoc={ydoc}
            provider={yProvider}
            participant={participant}
            isGenerating={isGenerating}
            generatingBy={generatingBy}
            generatingModel={generatingModel}
            systemPrompt={systemPromptText}
            activeBranchMessages={messages}
            modelA={config.modelA}
            modelB={config.modelB}
            compareMode={config.compareMode}
            blockedReason={blockedReason}
            onRunPrompt={handleRunPrompt}
            onStopGeneration={stopGeneration}
            onOpenShortcuts={() => setIsShortcutsOpen(true)}
          />
        </div>
      </div>

      {/* BYOK & Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        onClose={() => setIsSettingsOpen(false)}
        participant={participant}
        onUpdateParticipant={handleUpdateParticipant}
        apiKey={apiKey}
        apiProvider={apiProvider}
        onSaveApiKey={handleSaveApiKey}
      />

      {/* Keyboard Shortcuts Modal */}
      <ShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />
    </div>
  );
}
