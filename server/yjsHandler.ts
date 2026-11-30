import { WebSocket } from 'ws';
import http from 'http';
// @ts-ignore
import { setupWSConnection, setPersistence } from 'y-websocket/bin/utils';
import { yjsPersistence } from './yjsPersistence';

// y-websocket keeps documents in memory unless a persistence layer is registered.
setPersistence(yjsPersistence);

export function handleYjsConnection(ws: WebSocket, req: http.IncomingMessage) {
  try {
    const url = new URL(req.url || '', `http://${req.headers.host || 'localhost'}`);
    // Path can be /yjs/:docName or /yjs?room=:docName
    let docName = url.searchParams.get('room') || url.pathname.replace(/^\/yjs\/?/, '');
    if (!docName) {
      docName = 'coprompt-default';
    }

    console.log(`[YjsHandler] Syncing docName: ${docName}`);
    setupWSConnection(ws, req, { docName, gc: true });
  } catch (err) {
    console.error('[YjsHandler] Error establishing Yjs sync connection:', err);
  }
}
