import { WebSocket } from 'ws';
import { Participant, MessageNode, MarginComment, RoomConfig, RoomData } from '../src/types/room';

export type ConnectedClient = {
  ws: WebSocket;
  participant: Participant;
  roomId: string;
};

export type ActiveRoom = {
  id: string;
  config: RoomConfig;
  messages: MessageNode[];
  marginComments: MarginComment[];
  participants: Map<string, ConnectedClient>;
  isGenerating: boolean;
  abortController?: AbortController;
  generatingBy?: string;
  generatingModel?: string;
};
