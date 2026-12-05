'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import {
  Participant,
  MessageNode,
  MarginComment,
  RoomConfig,
  WsServerMessage,
  WsClientMessage,
  ApiProviderChoice,
  DeleteMode
} from '@/types/room';
import { DEFAULT_CONFIG } from '@/lib/constants';
import { Notice, isNoticeCurrent, pushNotice, scheduleNoticeDismiss } from '@/lib/notice';

interface UseCoPromptRoomReturn {
  config: RoomConfig;
  messages: MessageNode[];
  marginComments: MarginComment[];
  participants: Participant[];
  isGenerating: boolean;
  generatingBy?: string;
  generatingModel?: string;
  connected: boolean;
  viewedLeafId: string | null;
  isFollowingShared: boolean;
  /** Last refusal from the server (e.g. a branch delete that raced with a teammate). */
  notice: string | null;
  dismissNotice: () => void;
  updateConfig: (partial: Partial<RoomConfig>) => void;
  sendMessage: (content: string, role?: 'user' | 'whisper') => void;
  runPrompt: (
    promptText: string,
    apiKey?: string,
    systemPrompt?: string,
    provider?: ApiProviderChoice
  ) => void;
  stopGeneration: () => void;
  retryMessage: (
    messageId: string,
    apiKey?: string,
    systemPrompt?: string,
    provider?: ApiProviderChoice
  ) => void;
  addMarginComment: (
    messageId: string,
    text: string,
    quotedText?: string,
    parentCommentId?: string | null
  ) => void;
  resolveMarginComment: (commentId: string, resolved?: boolean) => void;
  deleteMessage: (messageId: string, mode?: DeleteMode) => void;
  deleteBranch: (leafId: string) => void;
  setActiveLeaf: (leafId: string) => void;
  pickWinner: (messageId: string) => void;
  setViewedLeaf: (leafId: string | null) => void;
  returnToSharedBranch: () => void;
  clearHistory: () => void;
}

export interface UseCoPromptRoomOptions {
  /** Override the room WebSocket endpoint; defaults to the app's port 3001. */
  wsUrl?: string;
}

export function useCoPromptRoom(
  roomId: string,
  participant: Participant | null,
  options: UseCoPromptRoomOptions = {}
): UseCoPromptRoomReturn {
  const [config, setConfig] = useState<RoomConfig>({ ...DEFAULT_CONFIG });
  const [messages, setMessages] = useState<MessageNode[]>([]);
  const [marginComments, setMarginComments] = useState<MarginComment[]>([]);
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  const [generatingBy, setGeneratingBy] = useState<string | undefined>();
  const [generatingModel, setGeneratingModel] = useState<string | undefined>();
  const [connected, setConnected] = useState<boolean>(false);
  const [noticeState, setNoticeState] = useState<Notice | null>(null);

  // Local branch viewing state (separate from shared room head config.activeLeafId)
  const [viewedLeafId, setViewedLeafIdState] = useState<string | null>(null);
  const [isFollowingShared, setIsFollowingShared] = useState<boolean>(true);
  const isFollowingRef = useRef<boolean>(true);
  const viewedLeafRef = useRef<string | null>(null);

  useEffect(() => {
    isFollowingRef.current = isFollowingShared;
  }, [isFollowingShared]);

  useEffect(() => {
    viewedLeafRef.current = viewedLeafId;
  }, [viewedLeafId]);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  // A fresh socket starts unknown to the server, including which branch this client
  // is viewing. The first ROOM_STATE on each connection re-announces that view.
  const needsViewSyncRef = useRef(false);
  const wsUrlOverride = options.wsUrl;

  const sendWs = useCallback((msg: WsClientMessage) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(msg));
    }
  }, []);

  useEffect(() => {
    if (!roomId || !participant) return;

    let isSubscribed = true;

    function connect() {
      const wsUrl =
        wsUrlOverride ??
        (typeof window !== 'undefined'
          ? `ws://${window.location.hostname}:3001/ws`
          : 'ws://localhost:3001/ws');

      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        if (!isSubscribed) return;
        setConnected(true);
        needsViewSyncRef.current = true;
        ws.send(
          JSON.stringify({
            type: 'JOIN_ROOM',
            roomId,
            participant,
          })
        );
      };

      ws.onmessage = (event) => {
        if (!isSubscribed) return;
        try {
          const msg: WsServerMessage = JSON.parse(event.data);
          handleServerMessage(msg);
        } catch (err) {
          console.error('[CoPrompt Client] Failed to parse message:', err);
        }
      };

      ws.onclose = () => {
        if (!isSubscribed) return;
        setConnected(false);
        reconnectTimeoutRef.current = setTimeout(connect, 2000);
      };

      ws.onerror = (err) => {
        console.error('[CoPrompt Client] WebSocket error:', err);
      };
    }

    function handleServerMessage(msg: WsServerMessage) {
      switch (msg.type) {
        case 'ROOM_STATE': {
          setConfig(msg.config);
          setMessages(msg.messages);
          setMarginComments(msg.marginComments);
          setParticipants(msg.participants);
          setIsGenerating(msg.isGenerating);
          setGeneratingBy(msg.generatingBy);
          setGeneratingModel(msg.generatingModel);

          const ids = new Set(msg.messages.map((m) => m.id));
          const viewed = viewedLeafRef.current;
          const isNewConnection = needsViewSyncRef.current;
          needsViewSyncRef.current = false;
          if (isFollowingRef.current) {
            setViewedLeafIdState(msg.config.activeLeafId);
            // A reconnect replaces the server-side participant, which loses its view.
            // Re-announce the head this client follows so deletion guards stay accurate.
            if (isNewConnection && msg.config.activeLeafId) {
              sendWs({ type: 'SET_VIEWED_LEAF', leafId: msg.config.activeLeafId });
            }
          } else if (viewed && !ids.has(viewed)) {
            // The branch this client was inspecting was deleted; follow the room head.
            setIsFollowingShared(true);
            setViewedLeafIdState(msg.config.activeLeafId);
          } else if (viewed && isNewConnection) {
            // The branch still exists; restore the viewer presence the new socket lost.
            sendWs({ type: 'SET_VIEWED_LEAF', leafId: viewed });
          }
          break;
        }

        case 'CONFIG_UPDATED':
          setConfig(msg.config);
          if (isFollowingRef.current) {
            setViewedLeafIdState(msg.config.activeLeafId);
            // Followers move with the shared head. Recording the new view keeps an old
            // branch from looking watched and blocking a later delete.
            if (
              msg.config.activeLeafId &&
              msg.config.activeLeafId !== viewedLeafRef.current
            ) {
              sendWs({ type: 'SET_VIEWED_LEAF', leafId: msg.config.activeLeafId });
            }
          }
          break;

        case 'PARTICIPANTS_UPDATED':
          setParticipants(msg.participants);
          break;

        case 'MESSAGE_ADDED':
          setMessages((prev) => {
            const exists = prev.find((m) => m.id === msg.message.id);
            if (exists) return prev;
            return [...prev, msg.message];
          });
          break;

        case 'MESSAGE_RESET':
          setMessages((prev) => {
            const exists = prev.find((m) => m.id === msg.message.id);
            if (!exists) return [...prev, msg.message];
            return prev.map((m) => (m.id === msg.message.id ? msg.message : m));
          });
          break;

        case 'STREAM_START':
          setIsGenerating(true);
          setGeneratingBy(msg.generatingBy);
          // A compare run starts both models at once and the server already labelled it
          // "A vs B"; whichever stream reports first must not replace that label.
          if (!msg.compareGroupId) setGeneratingModel(msg.modelId);
          break;

        case 'STREAM_CHUNK':
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id === msg.messageId) {
                return {
                  ...m,
                  content: (m.content || '') + msg.chunk,
                  isStreaming: true,
                };
              }
              return m;
            })
          );
          break;

        case 'STREAM_END':
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id === msg.messageId) {
                return {
                  ...m,
                  content: msg.fullContent,
                  isStreaming: false,
                  usage: msg.usage ?? m.usage,
                  isDemo: msg.isDemo ?? m.isDemo,
                };
              }
              return m;
            })
          );
          break;

        case 'STREAM_ERROR':
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id === msg.messageId) {
                return {
                  ...m,
                  content: m.content ? `${m.content}\n\n⚠️ ${msg.error}` : `⚠️ ${msg.error}`,
                  isStreaming: false,
                };
              }
              return m;
            })
          );
          break;

        case 'MARGIN_COMMENT_ADDED':
          setMarginComments((prev) => [...prev, msg.comment]);
          break;

        case 'MARGIN_COMMENT_RESOLVED':
          setMarginComments((prev) =>
            prev.map((c) => (c.id === msg.commentId ? { ...c, resolved: msg.resolved } : c))
          );
          break;

        case 'DELETE_REFUSED':
          setNoticeState((prev) => pushNotice(prev, msg.reason));
          break;

        case 'GENERATION_STATUS':
          setIsGenerating(msg.isGenerating);
          setGeneratingBy(msg.generatingBy);
          setGeneratingModel(msg.modelInfo);
          break;
      }
    }

    connect();

    return () => {
      isSubscribed = false;
      if (reconnectTimeoutRef.current) {
        clearTimeout(reconnectTimeoutRef.current);
      }
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, [roomId, participant, wsUrlOverride]);

  const effectiveLeafId = isFollowingShared ? config.activeLeafId : viewedLeafId;

  const updateConfig = useCallback((partial: Partial<RoomConfig>) => {
    sendWs({ type: 'UPDATE_CONFIG', config: partial });
  }, [sendWs]);

  const sendMessage = useCallback((content: string, role: 'user' | 'whisper' = 'user') => {
    if (!participant || !content.trim()) return;
    if (role !== 'whisper') {
      setIsFollowingShared(true);
    }
    sendWs({
      type: 'SEND_MESSAGE',
      message: {
        parentId: effectiveLeafId,
        role,
        authorName: participant.name,
        authorColor: participant.color,
        content: content.trim(),
      },
    });
  }, [sendWs, participant, effectiveLeafId]);

  const runPrompt = useCallback(
    (promptText: string, apiKey?: string, systemPrompt?: string, provider?: ApiProviderChoice) => {
      setIsFollowingShared(true);
      sendWs({
        type: 'RUN_PROMPT',
        promptText,
        apiKey,
        systemPrompt,
        provider,
        activeLeafId: effectiveLeafId,
      });
    },
    [sendWs, effectiveLeafId]
  );

  const stopGeneration = useCallback(() => {
    sendWs({ type: 'STOP_GENERATION' });
  }, [sendWs]);

  const retryMessage = useCallback(
    (messageId: string, apiKey?: string, systemPrompt?: string, provider?: ApiProviderChoice) => {
      setIsFollowingShared(true);
      sendWs({ type: 'RETRY_MESSAGE', messageId, apiKey, systemPrompt, provider });
    },
    [sendWs]
  );

  const addMarginComment = useCallback(
    (
      messageId: string,
      text: string,
      quotedText?: string,
      parentCommentId?: string | null
    ) => {
      if (!participant || !text.trim()) return;
      sendWs({
        type: 'ADD_MARGIN_COMMENT',
        comment: {
          messageId,
          parentCommentId: parentCommentId ?? null,
          text: text.trim(),
          quotedText,
          authorName: participant.name,
          authorColor: participant.color,
        },
      });
    },
    [sendWs, participant]
  );

  const resolveMarginComment = useCallback((commentId: string, resolved?: boolean) => {
    sendWs({
      type: 'RESOLVE_MARGIN_COMMENT',
      commentId,
      resolved,
    });
  }, [sendWs]);

  const deleteMessage = useCallback(
    (messageId: string, mode: DeleteMode = 'subtree') => {
      sendWs({ type: 'DELETE_MESSAGE', messageId, mode });
    },
    [sendWs]
  );

  const deleteBranch = useCallback(
    (leafId: string) => {
      sendWs({ type: 'DELETE_BRANCH', leafId });
    },
    [sendWs]
  );

  // The server moves the head to a real tip and puts this client's view there too, so
  // the follow-up CONFIG_UPDATED is what settles viewedLeafId. This never records a
  // compare winner; that is a separate intent (pickWinner).
  const setActiveLeaf = useCallback((leafId: string) => {
    setIsFollowingShared(true);
    setViewedLeafIdState(leafId);
    sendWs({
      type: 'SET_ACTIVE_LEAF',
      leafId,
    });
  }, [sendWs]);

  const pickWinner = useCallback((messageId: string) => {
    setIsFollowingShared(true);
    setViewedLeafIdState(messageId);
    sendWs({ type: 'SET_ACTIVE_LEAF', leafId: messageId, pickWinner: true });
  }, [sendWs]);

  const setViewedLeaf = useCallback((leafId: string | null) => {
    setIsFollowingShared(leafId === config.activeLeafId);
    setViewedLeafIdState(leafId);
    sendWs({
      type: 'SET_VIEWED_LEAF',
      leafId,
    });
  }, [sendWs, config.activeLeafId]);

  const returnToSharedBranch = useCallback(() => {
    setIsFollowingShared(true);
    setViewedLeafIdState(config.activeLeafId);
    sendWs({
      type: 'SET_VIEWED_LEAF',
      leafId: config.activeLeafId,
    });
  }, [sendWs, config.activeLeafId]);

  const clearHistory = useCallback(() => {
    setIsFollowingShared(true);
    setViewedLeafIdState(null);
    sendWs({ type: 'CLEAR_HISTORY' });
  }, [sendWs]);

  const dismissNotice = useCallback(() => setNoticeState(null), []);
  const notice = noticeState?.text ?? null;

  // A refusal is worth reading, not a permanent banner. The sequence guard means a
  // timer for an older refusal cannot clear a newer one that replaced it.
  useEffect(() => {
    if (!noticeState) return;
    const seq = noticeState.seq;
    return scheduleNoticeDismiss(() => {
      setNoticeState((prev) => (isNoticeCurrent(prev, seq) ? null : prev));
    });
  }, [noticeState]);

  return {
    config,
    messages,
    marginComments,
    participants,
    isGenerating,
    generatingBy,
    generatingModel,
    connected,
    viewedLeafId: effectiveLeafId,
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
  };
}
