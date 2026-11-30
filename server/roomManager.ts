import { WebSocket } from 'ws';
import {
  ActiveRoom,
  ConnectedClient
} from './types';
import {
  Participant,
  MessageNode,
  MarginComment,
  RoomConfig,
  WsServerMessage,
  TokenUsage
} from '../src/types/room';
import { persistence } from './persistence';
import { DEFAULT_CONFIG } from '../src/lib/constants';

function generateId(prefix = 'msg'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

export class RoomManager {
  private rooms: Map<string, ActiveRoom> = new Map();

  public getOrCreateRoom(roomId: string): ActiveRoom {
    let room = this.rooms.get(roomId);
    if (!room) {
      const persisted = persistence.loadRoom(roomId);
      room = {
        id: roomId,
        config: persisted.config || { ...DEFAULT_CONFIG },
        messages: persisted.messages || [],
        marginComments: persisted.marginComments || [],
        participants: new Map(),
        isGenerating: false,
      };
      this.rooms.set(roomId, room);
    }
    return room;
  }

  public joinRoom(roomId: string, client: ConnectedClient): void {
    const room = this.getOrCreateRoom(roomId);
    room.participants.set(client.participant.clientId, client);

    // Send initial ROOM_STATE to the joining client
    const stateMsg: WsServerMessage = {
      type: 'ROOM_STATE',
      roomId: room.id,
      config: room.config,
      messages: room.messages,
      marginComments: room.marginComments,
      participants: Array.from(room.participants.values()).map((c) => c.participant),
      isGenerating: room.isGenerating,
      generatingBy: room.generatingBy,
      generatingModel: room.generatingModel,
    };
    this.sendToClient(client.ws, stateMsg);

    // Broadcast updated participant list to everyone in the room
    this.broadcastParticipants(roomId);
    console.log(`[RoomManager] Participant ${client.participant.name} (${client.participant.clientId}) joined room ${roomId}`);
  }

  public leaveRoom(roomId: string, clientId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    room.participants.delete(clientId);
    console.log(`[RoomManager] Participant ${clientId} left room ${roomId}`);

    if (room.participants.size === 0) {
      this.persistRoom(roomId);
    } else {
      this.broadcastParticipants(roomId);
    }
  }

  public updateConfig(roomId: string, partial: Partial<RoomConfig>): void {
    const room = this.getOrCreateRoom(roomId);
    room.config = { ...room.config, ...partial };
    this.persistRoom(roomId);

    const msg: WsServerMessage = {
      type: 'CONFIG_UPDATED',
      config: room.config,
    };
    this.broadcastToRoom(roomId, msg);
  }

  public addMessage(
    roomId: string,
    data: Omit<MessageNode, 'id' | 'createdAt'> & { id?: string }
  ): MessageNode {
    const room = this.getOrCreateRoom(roomId);
    const message: MessageNode = {
      id: data.id || generateId('msg'),
      parentId: data.parentId !== undefined ? data.parentId : (room.config.activeLeafId ?? null),
      role: data.role,
      authorName: data.authorName,
      authorColor: data.authorColor,
      modelId: data.modelId,
      content: data.content,
      isStreaming: data.isStreaming,
      compareGroupId: data.compareGroupId,
      usage: data.usage,
      isDemo: data.isDemo,
      createdAt: Date.now(),
    };

    room.messages.push(message);

    // Advance shared activeLeafId for standard messages or the first compare response
    let leafUpdated = false;
    if (message.role !== 'whisper' && !message.compareGroupId) {
      room.config.activeLeafId = message.id;
      leafUpdated = true;
    } else if (
      message.compareGroupId &&
      message.role === 'assistant' &&
      room.config.activeLeafId === message.parentId
    ) {
      room.config.activeLeafId = message.id;
      leafUpdated = true;
    }

    this.persistRoom(roomId);

    const msg: WsServerMessage = {
      type: 'MESSAGE_ADDED',
      message,
    };
    this.broadcastToRoom(roomId, msg);

    if (leafUpdated) {
      this.broadcastToRoom(roomId, {
        type: 'CONFIG_UPDATED',
        config: room.config,
      });
    }
    return message;
  }

  public updateMessageContent(roomId: string, messageId: string, content: string, isStreaming = false): void {
    const room = this.getOrCreateRoom(roomId);
    const target = room.messages.find((m) => m.id === messageId);
    if (target) {
      target.content = content;
      target.isStreaming = isStreaming;
      this.persistRoom(roomId);
    }
  }

  /**
   * Clears an existing assistant message so it can be regenerated in place (retry).
   */
  public resetMessage(
    roomId: string,
    messageId: string,
    patch: { modelId?: string; isDemo?: boolean } = {}
  ): MessageNode | null {
    const room = this.getOrCreateRoom(roomId);
    const target = room.messages.find((m) => m.id === messageId);
    if (!target) return null;

    if (patch.modelId) {
      target.modelId = patch.modelId;
      target.authorName = patch.modelId;
    }
    target.content = '';
    target.isStreaming = true;
    target.usage = undefined;
    if (patch.isDemo !== undefined) target.isDemo = patch.isDemo;

    this.persistRoom(roomId);
    this.broadcastToRoom(roomId, { type: 'MESSAGE_RESET', message: target });
    return target;
  }

  public updateMessageUsage(roomId: string, messageId: string, usage: TokenUsage): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const target = room.messages.find((m) => m.id === messageId);
    if (!target) return;
    target.usage = usage;
    this.persistRoom(roomId);
  }

  public addMarginComment(
    roomId: string,
    data: Omit<MarginComment, 'id' | 'createdAt' | 'resolved'>
  ): MarginComment {
    const room = this.getOrCreateRoom(roomId);
    const comment: MarginComment = {
      id: generateId('comment'),
      messageId: data.messageId,
      parentCommentId: data.parentCommentId ?? null,
      quotedText: data.quotedText,
      authorName: data.authorName,
      authorColor: data.authorColor,
      text: data.text,
      resolved: false,
      createdAt: Date.now(),
    };

    room.marginComments.push(comment);

    // Replying to a resolved thread automatically revives it so the reply isn't hidden
    if (comment.parentCommentId) {
      const parent = room.marginComments.find((c) => c.id === comment.parentCommentId);
      if (parent && parent.resolved) {
        parent.resolved = false;
        this.broadcastToRoom(roomId, {
          type: 'MARGIN_COMMENT_RESOLVED',
          commentId: parent.id,
          resolved: false,
        });
      }
    }

    this.persistRoom(roomId);

    const msg: WsServerMessage = {
      type: 'MARGIN_COMMENT_ADDED',
      comment,
    };
    this.broadcastToRoom(roomId, msg);
    return comment;
  }

  public resolveMarginComment(roomId: string, commentId: string, resolved?: boolean): void {
    const room = this.getOrCreateRoom(roomId);
    const comment = room.marginComments.find((c) => c.id === commentId);
    if (comment) {
      comment.resolved = resolved !== undefined ? resolved : !comment.resolved;
      this.persistRoom(roomId);

      const msg: WsServerMessage = {
        type: 'MARGIN_COMMENT_RESOLVED',
        commentId,
        resolved: comment.resolved,
      };
      this.broadcastToRoom(roomId, msg);
    }
  }

  public setViewedLeaf(roomId: string, clientId: string, leafId: string | null): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const client = room.participants.get(clientId);
    if (!client) return;
    client.participant.viewedLeafId = leafId;
    this.broadcastParticipants(roomId);
  }

  public setActiveLeaf(roomId: string, leafId: string): void {
    const room = this.getOrCreateRoom(roomId);
    room.config.activeLeafId = leafId;
    this.persistRoom(roomId);

    const msg: WsServerMessage = {
      type: 'CONFIG_UPDATED',
      config: room.config,
    };
    this.broadcastToRoom(roomId, msg);
  }

  public clearHistory(roomId: string): void {
    const room = this.getOrCreateRoom(roomId);
    room.messages = [];
    room.marginComments = [];
    room.config.activeLeafId = null;
    this.persistRoom(roomId);

    const stateMsg: WsServerMessage = {
      type: 'ROOM_STATE',
      roomId: room.id,
      config: room.config,
      messages: room.messages,
      marginComments: room.marginComments,
      participants: Array.from(room.participants.values()).map((c) => c.participant),
      isGenerating: room.isGenerating,
      generatingBy: room.generatingBy,
      generatingModel: room.generatingModel,
    };
    this.broadcastToRoom(roomId, stateMsg);
  }

  public setGenerationStatus(
    roomId: string,
    isGenerating: boolean,
    generatingBy?: string,
    modelInfo?: string,
    abortController?: AbortController
  ): void {
    const room = this.getOrCreateRoom(roomId);
    room.isGenerating = isGenerating;
    room.generatingBy = generatingBy;
    room.generatingModel = modelInfo;
    room.abortController = abortController;

    const msg: WsServerMessage = {
      type: 'GENERATION_STATUS',
      isGenerating,
      generatingBy,
      modelInfo,
    };
    this.broadcastToRoom(roomId, msg);
  }

  public stopGeneration(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room || !room.isGenerating) return;

    if (room.abortController) {
      room.abortController.abort();
    }
    this.setGenerationStatus(roomId, false);
    console.log(`[RoomManager] Generation stopped in room ${roomId}`);
  }

  public broadcastParticipants(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    const participants = Array.from(room.participants.values()).map((c) => c.participant);
    const msg: WsServerMessage = {
      type: 'PARTICIPANTS_UPDATED',
      participants,
    };
    this.broadcastToRoom(roomId, msg);
  }

  public broadcastToRoom(roomId: string, message: WsServerMessage, excludeClientId?: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    const payload = JSON.stringify(message);
    room.participants.forEach((client, clientId) => {
      if (excludeClientId && clientId === excludeClientId) return;
      if (client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(payload);
      }
    });
  }

  public sendToClient(ws: WebSocket, message: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  public persistRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    persistence.saveRoom(
      room.id,
      room.config,
      room.messages,
      room.marginComments
    );
  }
}

export const roomManager = new RoomManager();
