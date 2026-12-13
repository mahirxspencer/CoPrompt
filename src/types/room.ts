export type Participant = {
  clientId: string;
  name: string;
  color: string; // hex color for cursor & badge
  viewedLeafId?: string | null; // tracks which branch this participant is currently inspecting
};

export type LlmProvider = 'openrouter' | 'google';

/** 'auto' lets the server detect the provider from the key format. */
export type ApiProviderChoice = LlmProvider | 'auto';

export type TokenUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export type MessageNode = {
  id: string;
  parentId: string | null; // enables tree branching/forking
  role: 'user' | 'assistant' | 'whisper';
  authorName: string;
  authorColor?: string;
  modelId?: string; // e.g., 'google/gemini-2.5-pro', 'anthropic/claude-sonnet-4'
  content: string;
  isStreaming?: boolean;
  compareGroupId?: string; // links two side-by-side assistant responses to the same prompt
  usage?: TokenUsage; // token usage recorded for assistant responses
  isDemo?: boolean; // true when the reply came from the local demo stream (no API key)
  createdAt: number;
};

export type MarginComment = {
  id: string;
  messageId: string;
  parentCommentId?: string | null; // null/undefined = thread starter; string = reply to thread starter
  quotedText?: string;
  authorName: string;
  authorColor: string;
  text: string;
  resolved: boolean;
  createdAt: number;
};

/**
 * How much of the branch a delete removes: the message and everything below it,
 * or just the message itself with its children lifted onto its parent.
 */
export type DeleteMode = 'subtree' | 'node';

export type RoomConfig = {
  modelA: string;
  modelB: string;
  compareMode: boolean;
  temperature: number;
  activeLeafId: string | null; // tracks the shared room head branch
  /** Explicit compare picks: compareGroupId -> chosen assistant message id. */
  comparePicks?: Record<string, string>;
};

export type RoomData = {
  id: string;
  config: RoomConfig;
  messages: MessageNode[];
  marginComments: MarginComment[];
  systemPrompt?: string;
};

/** One saved room on disk, as the server reports it. */
export type StoredRoomSummary = {
  id: string;
  /** File modification time in milliseconds; 0 when the stat failed. */
  updatedAt: number;
  messageCount: number;
  /** First message text, flattened to one short line; empty for a room with no text. */
  preview: string;
};

/** One saved room as the landing page shows it. */
export type SavedRoom = StoredRoomSummary & { activeParticipants: number };

// WebSocket protocol types
export type WsClientMessage =
  | { type: 'JOIN_ROOM'; roomId: string; participant: Participant }
  | { type: 'UPDATE_CONFIG'; config: Partial<RoomConfig> }
  | { type: 'SEND_MESSAGE'; message: Omit<MessageNode, 'id' | 'createdAt'> }
  | {
      type: 'RUN_PROMPT';
      apiKey?: string;
      promptText: string;
      activeLeafId: string | null;
      compareMode?: boolean;
      systemPrompt?: string;
      provider?: ApiProviderChoice;
    }
  | { type: 'STOP_GENERATION' }
  | {
      type: 'RETRY_MESSAGE';
      messageId: string;
      apiKey?: string;
      systemPrompt?: string;
      provider?: ApiProviderChoice;
    }
  | {
      type: 'ADD_MARGIN_COMMENT';
      comment: Omit<MarginComment, 'id' | 'createdAt' | 'resolved'>;
    }
  | { type: 'RESOLVE_MARGIN_COMMENT'; commentId: string; resolved?: boolean }
  | { type: 'DELETE_MESSAGE'; messageId: string; mode?: DeleteMode }
  | { type: 'DELETE_BRANCH'; leafId: string }
  | { type: 'SET_ACTIVE_LEAF'; leafId: string; pickWinner?: boolean }
  | { type: 'SET_VIEWED_LEAF'; leafId: string | null }
  | { type: 'CLEAR_HISTORY' };

export type WsServerMessage =
  | {
      type: 'ROOM_STATE';
      roomId: string;
      config: RoomConfig;
      messages: MessageNode[];
      marginComments: MarginComment[];
      participants: Participant[];
      isGenerating: boolean;
      generatingBy?: string;
      generatingModel?: string;
    }
  | { type: 'CONFIG_UPDATED'; config: RoomConfig }
  | { type: 'PARTICIPANTS_UPDATED'; participants: Participant[] }
  | { type: 'MESSAGE_ADDED'; message: MessageNode }
  | { type: 'MESSAGE_RESET'; message: MessageNode }
  | {
      type: 'STREAM_START';
      messageId: string;
      modelId: string;
      compareGroupId?: string;
      generatingBy: string;
    }
  | { type: 'STREAM_CHUNK'; messageId: string; chunk: string }
  | {
      type: 'STREAM_END';
      messageId: string;
      fullContent: string;
      usage?: TokenUsage;
      isDemo?: boolean;
    }
  | { type: 'STREAM_ERROR'; messageId?: string; error: string }
  | { type: 'MARGIN_COMMENT_ADDED'; comment: MarginComment }
  | { type: 'MARGIN_COMMENT_RESOLVED'; commentId: string; resolved: boolean }
  | { type: 'DELETE_REFUSED'; reason: string }
  | {
      type: 'GENERATION_STATUS';
      isGenerating: boolean;
      generatingBy?: string;
      modelInfo?: string;
    };
