/**
 * HTTP base of the real-time server. The browser pages run on Next.js (port 3000) and
 * the room list API runs on the WebSocket server (port 3001), so a same-origin fetch
 * would hit Next.js and 404. Use the same host the browser already reached, which also
 * keeps LAN access working.
 */
export function serverHttpBase(): string {
  if (typeof window === 'undefined') return 'http://localhost:3001';
  return `http://${window.location.hostname}:3001`;
}

/** WebSocket base of the real-time server, for the room and Yjs sockets. */
export function serverWsBase(): string {
  return serverHttpBase().replace(/^http/, 'ws');
}
