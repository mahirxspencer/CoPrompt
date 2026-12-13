import http from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { roomManager } from './roomManager';
import { handleYjsConnection } from './yjsHandler';
import { streamSingleModelResponse } from './llmStreamer';
import { WsClientMessage, Participant } from '../src/types/room';
import { yjsPersistence } from './yjsPersistence';
import { persistence } from './persistence';
import { promptRoomId } from './storagePaths';

const PORT = parseInt(process.env.PORT || '3001', 10);

// Yjs binds on its own socket, often after the room socket joins. When it discovers
// corruption, push the warning to the room instead of waiting for another join.
const notifyPromptRoom = (docName: string, notice: string) => {
  const roomId = promptRoomId(docName);
  if (!roomId) return;
  roomManager.notifyRoom(roomId, notice);
};
yjsPersistence.setRecoveryNotifier(notifyPromptRoom);
yjsPersistence.setSaveFailureNotifier(notifyPromptRoom);

const sendJson = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

/**
 * A browser may call the room API only from a page served by the same host, on any
 * port (Next.js runs on 3000/3100, this server on 3001). Without this check, every
 * website the user visits could list and delete local rooms through the wildcard CORS
 * policy. Requests with no Origin - curl, tests, server-side scripts - are allowed.
 */
function isSameHostRequest(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).hostname;
    const requestHost = new URL(`http://${req.headers.host || 'localhost'}`).hostname;
    return originHost === requestHost;
  } catch {
    return false;
  }
}

function applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin;
  if (!origin || !isSameHostRequest(req)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin');
}

const server = http.createServer((req, res) => {
  if (!isSameHostRequest(req)) {
    sendJson(res, 403, { error: 'This request did not come from the CoPrompt page.' });
    return;
  }
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, { status: 'ok', server: 'CoPrompt Real-Time Server', timestamp: Date.now() });
    return;
  }

  // POST only: a cross-site image or link cannot stop the server.
  if (req.method === 'POST' && url.pathname === '/shutdown') {
    sendJson(res, 200, { status: 'shutting_down' });
    setTimeout(() => {
      console.log('🛑 CoPrompt Real-Time Server shutting down...');
      yjsPersistence.flushAll();
      process.exit(0);
    }, 200);
    return;
  }

  // Saved-room discovery for the landing page. Reading never loads a room into memory
  // and never edits files, so a stale or unreadable room cannot take the server down.
  if (req.method === 'GET' && url.pathname === '/rooms') {
    const rooms = persistence.listRooms().map((room) => ({
      ...room,
      activeParticipants: roomManager.getParticipantCount(room.id),
    }));
    sendJson(res, 200, { rooms });
    return;
  }

  const deleteMatch = /^\/rooms\/([^/]+)$/.exec(url.pathname);
  if (req.method === 'DELETE' && deleteMatch) {
    let roomId: string;
    try {
      roomId = decodeURIComponent(deleteMatch[1]);
    } catch {
      sendJson(res, 400, { error: 'The room id is not valid.' });
      return;
    }
    if (!roomId) {
      sendJson(res, 400, { error: 'The room id is not valid.' });
      return;
    }

    // Deleting under a live room would leave its clients writing to files that are
    // gone, and a generation in flight would save the room back after the delete.
    const refusal = roomManager.getDeleteRefusal(roomId);
    if (refusal) {
      sendJson(res, 409, { error: refusal });
      return;
    }

    const roomFiles = persistence.deleteRoom(roomId);
    if (roomFiles.removed.length === 0) {
      sendJson(res, roomFiles.kept.length > 0 ? 409 : 404, {
        error:
          roomFiles.kept.length > 0
            ? 'The saved file for this room could not be read, so it was not deleted. Recover it in data/rooms.'
            : 'That room is not saved on this machine.',
      });
      return;
    }

    const docs = yjsPersistence.removeRoomDocs(roomId);
    roomManager.forgetRoom(roomId);
    console.log(`[Server] Deleted saved room ${roomId}`);
    sendJson(res, 200, {
      id: roomId,
      removed: [...roomFiles.removed, ...docs.removed],
      kept: [...roomFiles.kept, ...docs.kept],
    });
    return;
  }

  res.writeHead(404);
  res.end('Not Found');
});

// WebSocket Server for Yjs CRDT Sync
const yjsWss = new WebSocketServer({ noServer: true });

// WebSocket Server for CoPrompt Room State & LLM Broadcasting
const copromptWss = new WebSocketServer({ noServer: true });

// Sockets replaced by a newer connection for the same participant identity.
const supersededSockets = new WeakSet<WebSocket>();

server.on('upgrade', (req, socket, head) => {
  const host = req.headers.host || `localhost:${PORT}`;
  const url = new URL(req.url || '', `http://${host}`);

  if (url.pathname.startsWith('/yjs')) {
    yjsWss.handleUpgrade(req, socket, head, (ws) => {
      yjsWss.emit('connection', ws, req);
    });
  } else if (url.pathname.startsWith('/ws')) {
    copromptWss.handleUpgrade(req, socket, head, (ws) => {
      copromptWss.emit('connection', ws, req);
    });
  } else {
    // Default fallback to Yjs for raw y-websocket paths like ws://localhost:3001/:docName
    yjsWss.handleUpgrade(req, socket, head, (ws) => {
      yjsWss.emit('connection', ws, req);
    });
  }
});

yjsWss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
  handleYjsConnection(ws, req);
});

copromptWss.on('connection', (ws: WebSocket) => {
  let currentRoomId: string | null = null;
  let currentClientId: string | null = null;

  ws.on('message', async (raw) => {
    try {
      const data: WsClientMessage = JSON.parse(raw.toString());

      // A reload can briefly run two sockets under one clientId. Only the newest may
      // act, or the old tab could still type, delete, or move the room after being
      // replaced. JOIN_ROOM is how a socket becomes current in the first place.
      if (data.type !== 'JOIN_ROOM') {
        if (!currentRoomId || !currentClientId) return;
        if (!roomManager.isCurrentConnection(currentRoomId, currentClientId, ws)) {
          console.warn(
            `[Server] Ignoring ${data.type} from a superseded connection in room ${currentRoomId}`
          );
          return;
        }
      }

      switch (data.type) {
        case 'JOIN_ROOM': {
          // A socket that has already been replaced may still deliver an in-flight
          // JOIN; letting it through would take the identity back from the live tab.
          if (supersededSockets.has(ws)) {
            console.warn('[Server] Ignoring JOIN from a superseded connection');
            return;
          }
          // The same socket can join again (another room or a new identity). Drop the
          // old membership first so it does not linger as a ghost viewer.
          if (
            currentRoomId &&
            currentClientId &&
            (currentRoomId !== data.roomId || currentClientId !== data.participant.clientId)
          ) {
            roomManager.leaveRoom(currentRoomId, currentClientId, ws);
          }
          currentRoomId = data.roomId;
          currentClientId = data.participant.clientId;
          const replacedWs = roomManager.joinRoom(currentRoomId, {
            ws,
            participant: data.participant,
            roomId: currentRoomId,
          });
          if (replacedWs) supersededSockets.add(replacedWs);
          break;
        }

        case 'UPDATE_CONFIG': {
          if (!currentRoomId) return;
          roomManager.updateConfig(currentRoomId, data.config);
          break;
        }

        case 'SEND_MESSAGE': {
          if (!currentRoomId) return;
          roomManager.addMessage(currentRoomId, data.message);
          break;
        }

        case 'RUN_PROMPT': {
          if (!currentRoomId) return;
          const room = roomManager.getOrCreateRoom(currentRoomId);
          if (room.isGenerating) {
            console.warn(`[Server] Prompt run requested while already generating in room ${currentRoomId}`);
            return;
          }

          const client = room.participants.get(currentClientId || '');
          const authorName = client ? client.participant.name : 'User';
          const authorColor = client ? client.participant.color : undefined;

          // 1. Add user prompt to conversation tree
          const userMsg = roomManager.addMessage(currentRoomId, {
            parentId: data.activeLeafId !== undefined ? data.activeLeafId : room.config.activeLeafId,
            role: 'user',
            authorName,
            authorColor,
            content: data.promptText,
          });

          // 2. Setup concurrency lock
          const abortController = new AbortController();
          // Comparing a model against itself doubles the spend for no information, so a
          // room configured that way runs the one model instead.
          const isCompare =
            (data.compareMode ?? room.config.compareMode) &&
            room.config.modelA !== room.config.modelB;
          const modelInfo = isCompare
            ? `${room.config.modelA} vs ${room.config.modelB}`
            : room.config.modelA;

          roomManager.setGenerationStatus(
            currentRoomId,
            true,
            authorName,
            modelInfo,
            abortController
          );

          try {
            if (isCompare) {
              const compareGroupId = `cmp_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
              await Promise.allSettled([
                streamSingleModelResponse({
                  roomId: currentRoomId,
                  authorName,
                  authorColor,
                  promptText: data.promptText,
                  modelId: room.config.modelA,
                  temperature: room.config.temperature,
                  userApiKey: data.apiKey,
                  systemPrompt: data.systemPrompt,
                  provider: data.provider,
                  compareGroupId,
                  parentId: userMsg.id,
                  abortSignal: abortController.signal,
                }),
                streamSingleModelResponse({
                  roomId: currentRoomId,
                  authorName,
                  authorColor,
                  promptText: data.promptText,
                  modelId: room.config.modelB,
                  temperature: room.config.temperature,
                  userApiKey: data.apiKey,
                  systemPrompt: data.systemPrompt,
                  provider: data.provider,
                  compareGroupId,
                  parentId: userMsg.id,
                  abortSignal: abortController.signal,
                }),
              ]);
            } else {
              await streamSingleModelResponse({
                roomId: currentRoomId,
                authorName,
                authorColor,
                promptText: data.promptText,
                modelId: room.config.modelA,
                temperature: room.config.temperature,
                userApiKey: data.apiKey,
                systemPrompt: data.systemPrompt,
                provider: data.provider,
                parentId: userMsg.id,
                abortSignal: abortController.signal,
              });
            }
          } catch (err: any) {
            console.error(`[Server] Error running prompt in room ${currentRoomId}:`, err);
          } finally {
            roomManager.setGenerationStatus(currentRoomId, false);
          }
          break;
        }

        case 'STOP_GENERATION': {
          if (!currentRoomId) return;
          roomManager.stopGeneration(currentRoomId);
          break;
        }

        case 'RETRY_MESSAGE': {
          if (!currentRoomId) return;
          const room = roomManager.getOrCreateRoom(currentRoomId);
          if (room.isGenerating) {
            console.warn(`[Server] Retry requested while already generating in room ${currentRoomId}`);
            return;
          }

          const target = room.messages.find((m) => m.id === data.messageId);
          if (!target || target.role !== 'assistant') return;

          const parent = target.parentId
            ? room.messages.find((m) => m.id === target.parentId)
            : undefined;
          if (!parent || parent.role !== 'user') return;

          const client = room.participants.get(currentClientId || '');
          const authorName = client ? client.participant.name : 'User';
          const modelId = target.modelId || room.config.modelA;
          const abortController = new AbortController();

          roomManager.setGenerationStatus(currentRoomId, true, authorName, modelId, abortController);

          try {
            await streamSingleModelResponse({
              roomId: currentRoomId,
              authorName,
              promptText: parent.content,
              modelId,
              temperature: room.config.temperature,
              systemPrompt: data.systemPrompt,
              userApiKey: data.apiKey,
              provider: data.provider,
              parentId: target.parentId,
              compareGroupId: target.compareGroupId,
              reuseMessageId: target.id,
              abortSignal: abortController.signal,
            });
          } catch (err: any) {
            console.error(`[Server] Retry failed in room ${currentRoomId}:`, err);
          } finally {
            roomManager.setGenerationStatus(currentRoomId, false);
          }
          break;
        }

        case 'ADD_MARGIN_COMMENT': {
          if (!currentRoomId) return;
          roomManager.addMarginComment(currentRoomId, data.comment);
          break;
        }

        case 'RESOLVE_MARGIN_COMMENT': {
          if (!currentRoomId) return;
          roomManager.resolveMarginComment(currentRoomId, data.commentId, data.resolved);
          break;
        }

        case 'SET_ACTIVE_LEAF': {
          if (!currentRoomId) return;
          const headId = roomManager.setActiveLeaf(
            currentRoomId,
            data.leafId,
            data.pickWinner === true
          );
          // The head is normalized to a real tip, so this browser follows that tip too
          // instead of reporting itself on a fork point that has no branch chip.
          if (headId && currentClientId) {
            roomManager.setViewedLeaf(currentRoomId, currentClientId, headId);
          }
          break;
        }

        case 'SET_VIEWED_LEAF': {
          if (!currentRoomId || !currentClientId) return;
          roomManager.setViewedLeaf(currentRoomId, currentClientId, data.leafId);
          break;
        }

        case 'DELETE_MESSAGE': {
          if (!currentRoomId) return;
          const deleted = roomManager.deleteMessage(
            currentRoomId,
            data.messageId,
            data.mode ?? 'subtree'
          );
          if (!deleted) {
            // A chip or button can outlive its message when a teammate deletes first.
            roomManager.sendToClient(ws, {
              type: 'DELETE_REFUSED',
              reason: 'That message is already gone; the conversation changed.',
            });
          }
          break;
        }

        case 'DELETE_BRANCH': {
          if (!currentRoomId) return;
          const result = roomManager.deleteBranch(currentRoomId, data.leafId);
          if ('refused' in result) {
            console.warn(
              `[Server] Branch delete refused in room ${currentRoomId}: ${result.refused}`
            );
            // The client derives the same rules, but a race (a teammate starts viewing
            // between render and click) can only be answered here. Say why.
            roomManager.sendToClient(ws, { type: 'DELETE_REFUSED', reason: result.refused });
          }
          break;
        }

        case 'CLEAR_HISTORY': {
          if (!currentRoomId) return;
          // Clearing must also release the room lock, otherwise an in-flight stream
          // keeps broadcasting into a history that no longer exists.
          roomManager.stopGeneration(currentRoomId);
          roomManager.clearHistory(currentRoomId);
          break;
        }
      }
    } catch (err) {
      console.error('[Server] Failed to process message:', err);
    }
  });

  ws.on('close', () => {
    if (currentRoomId && currentClientId) {
      roomManager.leaveRoom(currentRoomId, currentClientId, ws);
    }
  });

  ws.on('error', (err) => {
    console.error('[Server] WebSocket error:', err);
  });
});

// Flush collaborative docs before the process exits (dev watcher restarts, Ctrl+C).
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    yjsPersistence.flushAll();
    process.exit(0);
  });
}

server.listen(PORT, () => {
  console.log(`🚀 CoPrompt Real-Time Server running on http://localhost:${PORT}`);
  console.log(`📡 WebSocket endpoints:`);
  console.log(`   - Yjs Multi-Cursor Sync: ws://localhost:${PORT}/yjs`);
  console.log(`   - CoPrompt Room State:   ws://localhost:${PORT}/ws`);
});
