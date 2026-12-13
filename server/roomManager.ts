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
import { yjsPersistence } from './yjsPersistence';
import { promptDocName } from './storagePaths';

const ROOM_SAVE_FAILURE_NOTICE =
  'Changes to this room cannot be saved. Its previous file is the only copy; stop the server and recover it in data/rooms.';
import { DEFAULT_CONFIG } from '../src/lib/constants';
import {
  checkBranchDelete,
  collectSubtreeIds,
  getAllBranchLeaves,
} from '../src/lib/branchUtils';
import type { DeleteMode } from '../src/types/room';

function generateId(prefix = 'msg'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

/**
 * The room head only means something on a branch tip. A fork point, or a node that has
 * grown children since it was picked, resolves to the newest tip below it so the branch
 * strip and branch path always have a real branch to show.
 */
function resolveBranchTip(messages: MessageNode[], id: string): string | null {
  const leaves = getAllBranchLeaves(messages);
  if (leaves.some((leaf) => leaf.id === id)) return id;
  const subtree = collectSubtreeIds(messages, id);
  return (
    leaves
      .filter((leaf) => subtree.has(leaf.id))
      .sort((a, b) => b.createdAt - a.createdAt)[0]?.id ?? null
  );
}

export class RoomManager {
  private rooms: Map<string, ActiveRoom> = new Map();
  /** Avoid spamming the same save-failure notice on every mutation. */
  private saveFailureNotified = new Set<string>();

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
      // A persisted head can predate a delete that already moved it, or a manual edit of
      // the JSON; never start a room with the head on a non-tip.
      if (room.config.activeLeafId) {
        room.config.activeLeafId = resolveBranchTip(room.messages, room.config.activeLeafId);
      }
      this.rooms.set(roomId, room);
    }
    return room;
  }

  public joinRoom(roomId: string, client: ConnectedClient): WebSocket | undefined {
    const room = this.getOrCreateRoom(roomId);
    const previous = room.participants.get(client.participant.clientId);
    // A replacement socket must be protected immediately, not one round trip later:
    // if the old connection was viewing a branch, keep that view on the participant
    // until the new client re-announces its own. Otherwise a delete in the gap sees
    // no viewer and can remove the branch under the reconnecting teammate.
    const participant = previous?.participant.viewedLeafId
      ? { ...client.participant, viewedLeafId: previous.participant.viewedLeafId }
      : client.participant;
    const connectedClient = { ...client, participant };
    room.participants.set(client.participant.clientId, connectedClient);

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
    this.sendToClient(connectedClient.ws, stateMsg);

    // A room that started fresh after an unreadable save, or whose saves are paused,
    // must not look normal to the people joining it. The banner holds one notice, so
    // combine them rather than letting the last warning hide the others.
    const promptName = promptDocName(roomId);
    const joinNotices = Array.from(
      new Set(
        [
          persistence.getRecoveryNotice(roomId),
          this.saveFailureNotified.has(roomId) ? ROOM_SAVE_FAILURE_NOTICE : undefined,
          yjsPersistence.getRecoveryNotice(promptName),
          yjsPersistence.getSaveFailureNotice(promptName),
        ].filter((notice): notice is string => Boolean(notice))
      )
    );
    if (joinNotices.length > 0) {
      this.sendToClient(connectedClient.ws, {
        type: 'DELETE_REFUSED',
        reason: joinNotices.join(' '),
      });
    }

    // Broadcast updated participant list to everyone in the room
    this.broadcastParticipants(roomId);
    console.log(`[RoomManager] Participant ${connectedClient.participant.name} (${connectedClient.participant.clientId}) joined room ${roomId}`);
    // The caller marks this socket as superseded; a late JOIN from it must not reclaim
    // the identity from the connection that replaced it.
    return previous && previous.ws !== connectedClient.ws ? previous.ws : undefined;
  }

  public leaveRoom(roomId: string, clientId: string, ws: WebSocket): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    const client = room.participants.get(clientId);
    if (!client) return;
    // A reload joins again with the same clientId before the old socket's close event
    // arrives. Removing by ID alone would delete the replacement and make the new tab
    // deaf; only the connection that still owns the identity may leave it.
    if (client.ws !== ws) return;

    room.participants.delete(clientId);
    console.log(`[RoomManager] Participant ${clientId} left room ${roomId}`);

    if (room.participants.size === 0) {
      this.persistRoom(roomId);
    } else {
      this.broadcastParticipants(roomId);
    }
  }

  /** Live viewers in a room; used by the saved-room list and its delete guard. */
  public getParticipantCount(roomId: string): number {
    return this.rooms.get(roomId)?.participants.size ?? 0;
  }

  /** Why a saved room must not be deleted right now, or null when deletion is safe. */
  public getDeleteRefusal(roomId: string): string | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    if (room.participants.size > 0) {
      return 'Someone is still in this room. Ask them to leave before you delete it.';
    }
    if (room.isGenerating) {
      return 'A response is still generating in this room. Stop it before you delete the room.';
    }
    return null;
  }

  /**
   * Drops a deleted room from memory. Without this, a later join would serve the old
   * copy and save it again, so the room would come back after its files were removed.
   */
  public forgetRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room?.abortController) room.abortController.abort();
    this.rooms.delete(roomId);
    this.saveFailureNotified.delete(roomId);
  }

  /** True only for the socket that currently owns this participant identity. */
  public isCurrentConnection(roomId: string, clientId: string, ws: WebSocket): boolean {
    return this.rooms.get(roomId)?.participants.get(clientId)?.ws === ws;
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

  public setActiveLeaf(roomId: string, leafId: string, pickWinner = false): string | null {
    const room = this.getOrCreateRoom(roomId);
    const headId = resolveBranchTip(room.messages, leafId) ?? room.config.activeLeafId ?? null;
    room.config.activeLeafId = headId;

    // Only an explicit pick may record a winner. Moving the head here - "Sync Everyone
    // Here", for one - must not relabel whichever card happens to be on that branch.
    const picked = pickWinner ? room.messages.find((m) => m.id === leafId) : undefined;
    if (picked?.compareGroupId) {
      room.config.comparePicks = {
        ...(room.config.comparePicks || {}),
        [picked.compareGroupId]: picked.id,
      };
    }

    this.persistRoom(roomId);

    const msg: WsServerMessage = {
      type: 'CONFIG_UPDATED',
      config: room.config,
    };
    this.broadcastToRoom(roomId, msg);
    return headId;
  }

  public clearHistory(roomId: string): void {
    const room = this.getOrCreateRoom(roomId);
    room.messages = [];
    room.marginComments = [];
    room.config.activeLeafId = null;
    room.config.comparePicks = {};
    this.persistRoom(roomId);
    this.broadcastRoomState(roomId);
  }

  /**
   * Deletes a message and everything hanging below it. A turn (user prompt) takes its
   * replies, the follow-up turns under them and any whispers attached to those nodes;
   * a whisper has no descendants, so this doubles as retracting a note.
   *
   * With mode 'node' only the one message goes: its children are lifted onto its parent,
   * so the rest of the conversation stays but no longer passes through it.
   */
  public deleteMessage(
    roomId: string,
    messageId: string,
    mode: DeleteMode = 'subtree'
  ): { removed: string[] } | null {
    const room = this.getOrCreateRoom(roomId);
    const target = room.messages.find((m) => m.id === messageId);
    if (!target) return null;

    if (mode === 'node') {
      // Spliced children keep their place in the tree, one level up.
      room.messages = room.messages.map((m) =>
        m.parentId === target.id ? { ...m, parentId: target.parentId } : m
      );
    }

    const removed =
      mode === 'node'
        ? new Set<string>([target.id])
        : collectSubtreeIds(room.messages, target.id);

    return this.removeMessages(roomId, removed, `from ${messageId}, ${mode}`);
  }

  /**
   * Deletes a whole side branch: every node from its leaf up to (not including) the fork
   * it grew from, plus the whispers on it. Refused when there is no fork, when the branch
   * holds the room head, or when a teammate is looking at it - yanking the conversation
   * out from under someone is never what they clicked.
   */
  public deleteBranch(
    roomId: string,
    leafId: string
  ): { removed: string[] } | { refused: string } {
    const room = this.getOrCreateRoom(roomId);
    const check = checkBranchDelete(
      room.messages,
      leafId,
      room.config.activeLeafId,
      Array.from(room.participants.values()).map((client) => ({
        name: client.participant.name,
        leafId: client.participant.viewedLeafId,
      }))
    );
    if ('refusal' in check) return { refused: check.refusal };

    const result = this.removeMessages(roomId, check.removed, `branch from ${leafId}`);
    return result ?? { refused: 'That branch no longer exists.' };
  }

  /** Shared delete cleanup: drops the nodes, repairs compare groups, picks and the head. */
  private removeMessages(
    roomId: string,
    removed: Set<string>,
    logLabel: string
  ): { removed: string[] } | null {
    const room = this.getOrCreateRoom(roomId);
    if (removed.size === 0) return null;

    // The in-flight stream may be writing into the node(s) we are about to drop.
    if (room.messages.some((m) => removed.has(m.id) && m.isStreaming)) {
      this.stopGeneration(roomId);
    }

    const touchedGroups = new Set<string>();
    for (const m of room.messages) {
      if (m.compareGroupId && removed.has(m.id)) touchedGroups.add(m.compareGroupId);
    }

    room.messages = room.messages
      .filter((m) => !removed.has(m.id))
      .map((m) => {
        if (!m.compareGroupId || !touchedGroups.has(m.compareGroupId)) return m;
        // Only half a comparison is left; render the survivor as a normal reply.
        const { compareGroupId, ...rest } = m;
        return rest;
      });

    if (room.config.comparePicks) {
      const picks: Record<string, string> = {};
      for (const [groupId, pickId] of Object.entries(room.config.comparePicks)) {
        const picked = room.messages.find((m) => m.id === pickId);
        if (picked?.compareGroupId === groupId) picks[groupId] = pickId;
      }
      room.config.comparePicks = picks;
    }

    room.marginComments = room.marginComments.filter((c) => !removed.has(c.messageId));

    // The head has to stay a branch tip or the branch strip and branch path break. Move it
    // to the newest surviving tip (the same one getActiveBranchPath falls back to).
    if (room.config.activeLeafId && removed.has(room.config.activeLeafId)) {
      const newestLeaf = getAllBranchLeaves(room.messages).sort(
        (a, b) => b.createdAt - a.createdAt
      )[0];
      room.config.activeLeafId = newestLeaf?.id ?? null;
    }
    room.participants.forEach((client) => {
      const viewed = client.participant.viewedLeafId;
      if (viewed && removed.has(viewed)) {
        client.participant.viewedLeafId = room.config.activeLeafId;
      }
    });

    this.persistRoom(roomId);
    console.log(
      `[RoomManager] Deleted ${removed.size} message(s) from room ${roomId} (${logLabel})`
    );

    this.broadcastParticipants(roomId);
    this.broadcastRoomState(roomId);

    return { removed: Array.from(removed) };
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

  /** Resends the whole room state; used after bulk tree changes (clear, delete). */
  private broadcastRoomState(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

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

  /** Push a non-deletion warning to everyone currently in the room. */
  public notifyRoom(roomId: string, reason: string): void {
    this.broadcastToRoom(roomId, { type: 'DELETE_REFUSED', reason });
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
        try {
          client.ws.send(payload);
        } catch (err) {
          // One broken socket must not stop delivery, persistence, or Yjs binding.
          console.error(`[RoomManager] Failed to send to ${clientId} in ${roomId}:`, err);
        }
      }
    });
  }

  public sendToClient(ws: WebSocket, message: WsServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(message));
      } catch (err) {
        console.error('[RoomManager] Failed to send to client:', err);
      }
    }
  }

  public persistRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;
    const saved = persistence.saveRoom(
      room.id,
      room.config,
      room.messages,
      room.marginComments
    );
    if (!saved) {
      if (!this.saveFailureNotified.has(roomId)) {
        this.saveFailureNotified.add(roomId);
        this.broadcastToRoom(roomId, {
          type: 'DELETE_REFUSED',
          reason: ROOM_SAVE_FAILURE_NOTICE,
        });
      }
    } else {
      this.saveFailureNotified.delete(roomId);
    }
  }
}

export const roomManager = new RoomManager();
