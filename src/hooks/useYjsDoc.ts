'use client';

import { useEffect, useState, useRef } from 'react';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { Participant } from '@/types/room';
import { PROMPT_DOC_PREFIX } from '@/lib/constants';

interface UseYjsDocReturn {
  doc: Y.Doc | null;
  provider: WebsocketProvider | null;
  connected: boolean;
}

export function useYjsDoc(roomId: string, participant: Participant | null): UseYjsDocReturn {
  const [doc, setDoc] = useState<Y.Doc | null>(null);
  const [provider, setProvider] = useState<WebsocketProvider | null>(null);
  const [connected, setConnected] = useState<boolean>(false);
  const ref = useRef<{ doc: Y.Doc; provider: WebsocketProvider } | null>(null);

  useEffect(() => {
    if (!roomId) return;

    const ydoc = new Y.Doc();
    const serverHost = typeof window !== 'undefined'
      ? `${window.location.hostname}:3001`
      : 'localhost:3001';
    const wsUrl = `ws://${serverHost}/yjs`;

    const wsProvider = new WebsocketProvider(
      wsUrl,
      `${PROMPT_DOC_PREFIX}${roomId}`,
      ydoc,
      { connect: true }
    );

    ref.current = { doc: ydoc, provider: wsProvider };
    setDoc(ydoc);
    setProvider(wsProvider);

    wsProvider.on('status', (event: { status: 'connected' | 'connecting' | 'disconnected' }) => {
      setConnected(event.status === 'connected');
    });

    return () => {
      wsProvider.disconnect();
      wsProvider.destroy();
      ydoc.destroy();
      ref.current = null;
      setDoc(null);
      setProvider(null);
      setConnected(false);
    };
  }, [roomId]);

  // Update Yjs awareness when participant info changes
  useEffect(() => {
    if (provider && participant) {
      provider.awareness.setLocalStateField('user', {
        name: participant.name,
        color: participant.color,
        clientId: participant.clientId,
      });
    }
  }, [provider, participant]);

  return { doc, provider, connected };
}
