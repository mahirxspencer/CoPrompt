import { spawn, execFileSync, execSync } from 'child_process';
import net from 'net';
import os from 'os';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import {
  assembleLlmContext,
  getActiveBranchPath,
  getAllBranchLeaves,
  getSubtreeSizes,
  getDeletableBranchIds,
} from './src/lib/branchUtils';
import { buildDeleteCopy } from './src/lib/deleteCopy';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';
import { NoticeBanner } from './src/components/NoticeBanner';
import { Workspace } from './src/components/Workspace';
import { useCoPromptRoom } from './src/hooks/useCoPromptRoom';
import {
  NOTICE_DURATION_MS,
  isNoticeCurrent,
  pushNotice,
  scheduleNoticeDismiss,
} from './src/lib/notice';
import { MessageNode, MarginComment, Participant, RoomConfig } from './src/types/room';
import { roomManager } from './server/roomManager';
import { streamSingleModelResponse } from './server/llmStreamer';
import { estimateCostUsd, summarizeUsage } from './src/lib/pricing';
import { yjsPersistence } from './server/yjsPersistence';
import { persistence } from './server/persistence';
import {
  docFileName,
  legacyDocFileName,
  legacyRoomFileName,
  promptDocName,
  roomFileName,
  roomIdFromDocFile,
} from './server/storagePaths';
import { DEFAULT_CONFIG, getModelSelectOptions, PRESET_MODELS } from './src/lib/constants';
import { seedSystemPrompt } from './src/lib/seedSystemPrompt';
import { exportRoomToMarkdown } from './src/lib/exportUtils';
import { decodeRoomId, roomPath } from './src/lib/roomPath';
import {
  detectProviderFromKey,
  incompatibleModelReason,
  isModelBlockedForProvider,
  isModelCompatibleWithProvider,
  resolveKeyProvider,
} from './src/lib/providers';
import fs from 'fs';
import path from 'path';

async function getAvailablePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

function killProcessTree(pid?: number) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // Ignore errors if process already exited
  }
}

const DATA_ROOMS_DIR = path.join(process.cwd(), 'data', 'rooms');
const DATA_YDOCS_DIR = path.join(process.cwd(), 'data', 'ydocs');

function snapshotDataFiles(): Set<string> {
  const snapshot = new Set<string>();
  for (const dir of [DATA_ROOMS_DIR, DATA_YDOCS_DIR]) {
    try {
      for (const file of fs.readdirSync(dir)) snapshot.add(path.join(dir, file));
    } catch {
      // Directory does not exist yet
    }
  }
  return snapshot;
}

/** Deletes room/yjs files the test run created, so `npm test` leaves no artifacts. */
function cleanupNewDataFiles(before: Set<string>): number {
  let removed = 0;
  for (const dir of [DATA_ROOMS_DIR, DATA_YDOCS_DIR]) {
    try {
      for (const file of fs.readdirSync(dir)) {
        const full = path.join(dir, file);
        if (before.has(full)) continue;
        fs.unlinkSync(full);
        removed++;
      }
    } catch {
      // Ignore missing directories
    }
  }
  return removed;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls until a socket-driven condition holds, so tests never depend on fixed delays. */
async function until(label: string, check: () => boolean, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

interface RoomClientState {
  messages: MessageNode[];
  config: RoomConfig | null;
  participants: Participant[];
  refusals: string[];
  isGenerating: boolean;
  erroredMessages: Set<string>;
}

function createRoomClientState(): RoomClientState {
  return {
    messages: [],
    config: null,
    participants: [],
    refusals: [],
    isGenerating: false,
    erroredMessages: new Set<string>(),
  };
}

/** Applies one server message; split out so stream handling can be tested without a socket. */
function applyRoomClientMessage(state: RoomClientState, data: any): void {
  switch (data.type) {
    case 'ROOM_STATE':
      state.messages = data.messages;
      state.config = data.config;
      state.participants = data.participants;
      state.isGenerating = data.isGenerating;
      break;
    case 'CONFIG_UPDATED':
      state.config = data.config;
      break;
    case 'PARTICIPANTS_UPDATED':
      state.participants = data.participants;
      break;
    case 'MESSAGE_ADDED':
      if (!state.messages.some((m) => m.id === data.message.id)) {
        state.messages = [...state.messages, data.message];
      }
      break;
    case 'MESSAGE_RESET':
      state.erroredMessages.delete(data.message.id);
      if (!state.messages.some((m) => m.id === data.message.id)) {
        state.messages = [...state.messages, data.message];
      } else {
        state.messages = state.messages.map((m) =>
          m.id === data.message.id ? data.message : m
        );
      }
      break;
    case 'STREAM_START':
      if (data.messageId) state.erroredMessages.delete(data.messageId);
      break;
    case 'STREAM_CHUNK':
      state.messages = state.messages.map((m) =>
        m.id === data.messageId ? { ...m, content: m.content + data.chunk } : m
      );
      break;
    case 'STREAM_END':
      if (data.messageId) state.erroredMessages.delete(data.messageId);
      state.messages = state.messages.map((m) =>
        m.id === data.messageId
          ? {
              ...m,
              content: data.fullContent,
              isStreaming: false,
              usage: data.usage ?? m.usage,
              isDemo: data.isDemo ?? m.isDemo,
            }
          : m
      );
      break;
    case 'STREAM_ERROR': {
      // An error without an id still leaves every assistant reply in doubt.
      const errorIds: string[] = data.messageId
        ? [data.messageId]
        : state.messages.filter((m) => m.role === 'assistant').map((m) => m.id);
      for (const id of errorIds) state.erroredMessages.add(id);
      state.messages = state.messages.map((m) =>
        errorIds.includes(m.id)
          ? {
              ...m,
              content: m.content ? `${m.content}\n\n⚠️ ${data.error}` : `⚠️ ${data.error}`,
              isStreaming: false,
            }
          : m
      );
      break;
    }
    case 'GENERATION_STATUS':
      state.isGenerating = data.isGenerating;
      break;
    case 'DELETE_REFUSED':
      state.refusals.push(data.reason);
      break;
  }
}

// A failed stream can carry partial text and a trailing marker, so check both.
function isCleanReplyMessage(state: RoomClientState, m: MessageNode): boolean {
  return (
    m.role === 'assistant' &&
    m.content.length > 0 &&
    !state.erroredMessages.has(m.id) &&
    !m.content.includes('⚠️')
  );
}

/** One socket test client: joins a room and keeps the streamed state it needs for assertions. */
async function openRoomClient(roomWsUrl: string, roomId: string, participant: Participant) {
  const ws = new WebSocket(roomWsUrl);
  const state = createRoomClientState();

  ws.on('message', (raw) => {
    applyRoomClientMessage(state, JSON.parse(raw.toString()));
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });

  const send = (payload: Record<string, unknown>) => ws.send(JSON.stringify(payload));
  send({ type: 'JOIN_ROOM', roomId, participant });
  await until(`${participant.name} joined`, () => state.config !== null);

  const clearRefusals = () => {
    state.refusals.length = 0;
  };

  const isCleanReply = (m: MessageNode) => isCleanReplyMessage(state, m);

  return { ws, state, send, clearRefusals, isCleanReply };
}

// 12. Test fork branch creation and branch deletion end to end over the socket
async function testBranchCreationAndDeletionOverWs(roomWsUrl: string) {
  console.log('\n--- 12. Testing Fork Branch Creation & Branch Deletion Over the Wire ---');
  const roomId = 'test-branch-wire-' + Date.now();
  const { ws, state, send, clearRefusals, isCleanReply } = await openRoomClient(
    roomWsUrl,
    roomId,
    {
      clientId: 'user_a',
      name: 'Alice',
      color: '#3b82f6',
    }
  );
  const finishedReplies = () => state.messages.filter(isCleanReply);
  const lastRefusal = () => state.refusals[state.refusals.length - 1];

  // First turn over the wire: prompt, streamed reply, head on the reply, one branch.
  send({ type: 'RUN_PROMPT', promptText: 'First prompt', activeLeafId: null });
  await until(
    'first answer',
    () =>
      !state.isGenerating &&
      finishedReplies().length === 1 &&
      state.messages.length === 2
  );

  const firstPrompt = state.messages.find((m) => m.role === 'user');
  const firstAnswer = state.messages.find((m) => m.role === 'assistant');
  if (!firstPrompt || !firstAnswer) {
    throw new Error('First turn did not produce a prompt and a reply');
  }
  if (!isCleanReply(firstAnswer)) {
    throw new Error('First answer did not stream cleanly');
  }
  if (state.config?.activeLeafId !== firstAnswer.id) {
    throw new Error(`Head should sit on the first reply, got ${state.config?.activeLeafId}`);
  }
  if (getAllBranchLeaves(state.messages).length !== 1) {
    throw new Error('A single turn should be a single branch');
  }

  // Fork from the first prompt: the new prompt must attach at that node, not at the head.
  send({ type: 'RUN_PROMPT', promptText: 'Forked prompt', activeLeafId: firstPrompt.id });
  await until(
    'forked answer',
    () =>
      !state.isGenerating &&
      finishedReplies().length === 2 &&
      state.messages.length === 4
  );

  const forkedPrompt = state.messages.find((m) => m.content === 'Forked prompt');
  const forkedAnswer = state.messages.find(
    (m) => m.role === 'assistant' && m.parentId === forkedPrompt?.id
  );
  if (!forkedPrompt || !forkedAnswer) {
    throw new Error('Fork run did not produce a prompt and a reply');
  }
  if (!isCleanReply(forkedAnswer)) {
    throw new Error('Forked answer did not stream cleanly');
  }
  if (forkedPrompt.parentId !== firstPrompt.id) {
    throw new Error(
      `Forked prompt attached to ${forkedPrompt.parentId}, expected the forked node ${firstPrompt.id}`
    );
  }
  const leavesAfterFork = getAllBranchLeaves(state.messages);
  if (leavesAfterFork.length !== 2) {
    throw new Error(`Fork should add a second branch, got ${leavesAfterFork.length}`);
  }
  if (!leavesAfterFork.some((leaf) => leaf.id === firstAnswer.id)) {
    throw new Error('The original branch tip disappeared when the fork was created');
  }
  if (state.config?.activeLeafId !== forkedAnswer.id) {
    throw new Error('Running on a fork should move the head onto the new branch');
  }
  console.log('✅ Fork run attaches the prompt at the forked node and adds a second branch');

  // The new branch holds the head, so deleting it must be refused.
  clearRefusals();
  send({ type: 'DELETE_BRANCH', leafId: forkedAnswer.id });
  await until('head branch refusal', () => state.refusals.length > 0);
  if (!lastRefusal()?.includes('room head')) {
    throw new Error(`Head-branch refusal did not reach the client: ${lastRefusal()}`);
  }
  if (!state.messages.some((m) => m.id === forkedPrompt.id)) {
    throw new Error('Deleting the branch that holds the room head was allowed');
  }
  console.log('✅ Branch delete refuses the head branch and says why');

  // Move the room head back to the first branch, then delete the fork.
  send({ type: 'SET_ACTIVE_LEAF', leafId: firstAnswer.id });
  await until('head move', () => state.config?.activeLeafId === firstAnswer.id);

  send({ type: 'DELETE_BRANCH', leafId: forkedAnswer.id });
  await until('branch delete', () => !state.messages.some((m) => m.id === forkedPrompt.id));

  if (state.messages.length !== 2) {
    throw new Error(
      `Branch delete left ${state.messages.length} messages, expected the first turn only`
    );
  }
  const leavesAfterDelete = getAllBranchLeaves(state.messages);
  if (leavesAfterDelete.length !== 1 || leavesAfterDelete[0].id !== firstAnswer.id) {
    throw new Error(
      `Branch delete left tips ${JSON.stringify(leavesAfterDelete.map((m) => m.id))}`
    );
  }
  if (state.config?.activeLeafId !== firstAnswer.id) {
    throw new Error('Branch delete moved the head off the surviving branch');
  }
  console.log('✅ Branch delete removes the fork back to its parent and keeps the head branch');

  // The surviving branch is the whole conversation, so it is no longer deletable.
  clearRefusals();
  send({ type: 'DELETE_BRANCH', leafId: firstAnswer.id });
  await until('only branch refusal', () => state.refusals.length > 0);
  if (!lastRefusal()?.includes('no fork above it')) {
    throw new Error(`Only-branch refusal did not explain why: ${lastRefusal()}`);
  }
  if (state.messages.length !== 2) {
    throw new Error('Deleting the only remaining branch was allowed');
  }
  console.log('✅ Branch delete refuses the only remaining branch and says why');

  // Compare mode with the same model on both sides is demoted to one run, not two.
  const sharedModel = 'google/gemini-2.5-flash';
  send({
    type: 'UPDATE_CONFIG',
    config: { modelA: sharedModel, modelB: sharedModel, compareMode: true },
  });
  await until(
    'same-model compare config',
    () =>
      state.config?.modelA === sharedModel &&
      state.config?.modelB === sharedModel &&
      state.config?.compareMode === true
  );

  const beforeSharedRun = state.messages.length;
  const assistantsBefore = state.messages.filter((m) => m.role === 'assistant').length;
  send({
    type: 'RUN_PROMPT',
    promptText: 'Same model on both sides',
    activeLeafId: state.config?.activeLeafId ?? null,
  });
  await until(
    'demoted compare run',
    () => !state.isGenerating && state.messages.length === beforeSharedRun + 2
  );

  const assistantsAfter = state.messages.filter((m) => m.role === 'assistant');
  if (assistantsAfter.length !== assistantsBefore + 1) {
    throw new Error(
      `Same-model compare produced ${assistantsAfter.length - assistantsBefore} responses, expected 1`
    );
  }
  const demotedReply = assistantsAfter[assistantsAfter.length - 1];
  if (demotedReply.compareGroupId) {
    throw new Error('Same-model compare still produced a compare card');
  }
  if (state.config?.activeLeafId !== demotedReply.id) {
    throw new Error('Demoted compare run did not move the head onto its single reply');
  }
  console.log('✅ Compare mode with the same model on both sides runs it once');

  // A delete aimed at a message that is already gone answers instead of failing silently.
  clearRefusals();
  send({ type: 'DELETE_MESSAGE', messageId: 'msg_that_never_existed' });
  await until('missing message refusal', () => state.refusals.length > 0);
  if (!lastRefusal()?.includes('already gone')) {
    throw new Error(`Missing-message delete did not report a reason: ${lastRefusal()}`);
  }
  console.log('✅ A delete for a message that no longer exists reports back');

  ws.close();
}

// 13. Two clients: a branch a teammate is viewing cannot be deleted until they leave
async function testTwoClientBranchDeleteRefusal(roomWsUrl: string) {
  console.log('\n--- 13. Testing Two-Client Branch Delete Refusal ---');
  const roomId = 'test-two-client-refusal-' + Date.now();

  const alice = await openRoomClient(roomWsUrl, roomId, {
    clientId: 'two_a',
    name: 'Alice',
    color: '#3b82f6',
  });
  let bob = await openRoomClient(roomWsUrl, roomId, {
    clientId: 'two_b',
    name: 'Bob',
    color: '#3b82f6',
  });

  alice.send({ type: 'RUN_PROMPT', promptText: 'Shared prompt', activeLeafId: null });
  await until('shared answer', () => {
    const reply = alice.state.messages.find((m) => m.role === 'assistant');
    return (
      !alice.state.isGenerating &&
      alice.state.messages.length === 2 &&
      Boolean(reply) &&
      alice.isCleanReply(reply!)
    );
  });

  const sharedPrompt = alice.state.messages.find((m) => m.role === 'user');
  const sharedAnswer = alice.state.messages.find((m) => m.role === 'assistant');
  if (!sharedPrompt || !sharedAnswer) throw new Error('Shared turn was not created');
  if (!alice.isCleanReply(sharedAnswer)) {
    throw new Error('Shared answer did not stream cleanly');
  }

  alice.send({
    type: 'RUN_PROMPT',
    promptText: 'Forked prompt',
    activeLeafId: sharedPrompt.id,
  });
  await until(
    'forked answer',
    () =>
      !alice.state.isGenerating &&
      alice.state.messages.length === 4 &&
      alice.state.messages.filter(alice.isCleanReply).length === 2
  );

  const forkedPrompt = alice.state.messages.find((m) => m.content === 'Forked prompt');
  const forkedAnswer = alice.state.messages.find(
    (m) => m.role === 'assistant' && m.parentId === forkedPrompt?.id
  );
  if (!forkedPrompt || !forkedAnswer) throw new Error('Forked turn was not created');
  if (forkedPrompt.parentId !== sharedPrompt.id) {
    throw new Error(
      `Fork prompt attached to ${forkedPrompt.parentId}, expected the shared prompt ${sharedPrompt.id}`
    );
  }
  if (!alice.isCleanReply(forkedAnswer)) {
    throw new Error('Forked answer did not stream cleanly');
  }

  // Park the room head on the shared branch; the fork becomes deletable from Alice's view.
  alice.send({ type: 'SET_ACTIVE_LEAF', leafId: sharedAnswer.id });
  await until(
    'head on the shared branch',
    () => alice.state.config?.activeLeafId === sharedAnswer.id
  );

  bob.send({ type: 'SET_VIEWED_LEAF', leafId: forkedAnswer.id });
  await until(
    'Bob on the forked branch',
    () =>
      alice.state.participants.some(
        (p) => p.clientId === 'two_b' && p.viewedLeafId === forkedAnswer.id
      )
  );

  alice.clearRefusals();
  alice.send({ type: 'DELETE_BRANCH', leafId: forkedAnswer.id });
  await until('refusal that names Bob', () => alice.state.refusals.length > 0);
  const refusal = alice.state.refusals[alice.state.refusals.length - 1];
  if (!refusal.includes('Bob is viewing that branch')) {
    throw new Error(`Branch refusal did not name the viewer: ${refusal}`);
  }
  if (!alice.state.messages.some((m) => m.id === forkedAnswer.id)) {
    throw new Error('The viewed branch was deleted despite the refusal');
  }
  console.log('✅ Two clients: deleting a branch a teammate is viewing is refused by name');

  // Take over Bob's identity while the old socket is still present, and deliberately
  // do not re-announce the view. The replacement must be protected immediately.
  const oldBob = bob;
  bob = await openRoomClient(roomWsUrl, roomId, {
    clientId: 'two_b',
    name: 'Bob',
    color: '#3b82f6',
  });
  await until(
    'the replacement viewer to keep the fork without re-announcing it',
    () =>
      alice.state.participants.some(
        (p) => p.clientId === 'two_b' && p.viewedLeafId === forkedAnswer.id
      )
  );
  oldBob.ws.close();
  console.log('✅ A replacement viewer is protected before it re-announces its branch');

  bob.send({ type: 'SET_VIEWED_LEAF', leafId: null });
  await until(
    'Bob left the branch',
    () => !alice.state.participants.find((p) => p.clientId === 'two_b')?.viewedLeafId
  );

  alice.send({ type: 'DELETE_BRANCH', leafId: forkedAnswer.id });
  await until(
    'branch deleted after the viewer left',
    () => !alice.state.messages.some((m) => m.id === forkedPrompt.id)
  );
  if (alice.state.messages.length !== 2) {
    throw new Error(`Branch delete left ${alice.state.messages.length} messages, expected 2`);
  }
  if (alice.state.config?.activeLeafId !== sharedAnswer.id) {
    throw new Error('Deleting the fork moved the head off the shared branch');
  }
  console.log('✅ After the viewer leaves, the same delete succeeds and keeps the head branch');

  alice.ws.close();
  bob.ws.close();
}

// 14. Test the refusal notice's sequence, dismiss timer, and banner rendering
async function testNoticeBannerAndDismissal() {
  console.log('\n--- 14. Testing Refusal Notice Banner & Dismissal ---');

  const first = pushNotice(null, 'Bob is viewing that branch.');
  if (first.seq !== 1 || first.text !== 'Bob is viewing that branch.') {
    throw new Error('The first refusal was not recorded');
  }

  const repeated = pushNotice(first, 'Bob is viewing that branch.');
  if (repeated.seq !== first.seq + 1) {
    throw new Error('An identical refusal did not restart the notice timer');
  }

  const replaced = pushNotice(repeated, 'The room head moved.');
  if (replaced.text !== 'The room head moved.' || replaced.seq !== repeated.seq + 1) {
    throw new Error('A new refusal did not replace the previous notice');
  }

  if (!isNoticeCurrent(replaced, replaced.seq)) {
    throw new Error('The current notice was treated as stale');
  }
  if (isNoticeCurrent(replaced, repeated.seq) || isNoticeCurrent(null, 1)) {
    throw new Error('A stale timer could dismiss the wrong notice');
  }
  console.log('✅ Refusal notices replace their text and only the current one may be dismissed');

  if (NOTICE_DURATION_MS !== 6000) {
    throw new Error(`Notice lifetime changed to ${NOTICE_DURATION_MS}ms without updating its test`);
  }

  let fired = 0;
  const cancelFired = scheduleNoticeDismiss(() => {
    fired += 1;
  }, 30);
  await until('scheduled dismiss', () => fired === 1, 1000);
  cancelFired();
  if (fired !== 1) {
    throw new Error(`Scheduled dismiss fired ${fired} times, expected once`);
  }

  let cancelledFired = 0;
  const cancelBeforeFire = scheduleNoticeDismiss(() => {
    cancelledFired += 1;
  }, 40);
  cancelBeforeFire();
  await sleep(200);
  if (cancelledFired !== 0) {
    throw new Error('A cancelled notice timer still fired');
  }
  console.log('✅ The notice timer fires once and cancels cleanly');

  const shown = renderToStaticMarkup(
    React.createElement(NoticeBanner, {
      notice: 'Bob is viewing that branch.',
      onDismiss: () => {},
    })
  );
  if (
    !shown.includes('Bob is viewing that branch.') ||
    !shown.includes('Dismiss') ||
    !shown.includes('role="status"')
  ) {
    throw new Error(`Notice banner did not render as an announced refusal: ${shown}`);
  }

  const withoutDismiss = renderToStaticMarkup(
    React.createElement(NoticeBanner, { notice: 'Read only.' })
  );
  if (withoutDismiss.includes('Dismiss')) {
    throw new Error('Notice banner offered a dismiss control without a handler');
  }

  if (renderToStaticMarkup(React.createElement(NoticeBanner, { notice: null })) !== '') {
    throw new Error('Notice banner rendered while there was no notice');
  }
  console.log('✅ The banner renders the refusal with a dismiss control and nothing when idle');
}

// 15. Test a real server refusal flowing through the mounted hook into the banner
async function testNoticeReachesTheBanner(roomWsUrl: string) {
  console.log('\n--- 15. Testing a Real Refusal Reaches the Mounted Banner ---');
  const roomId = 'test-notice-real-' + Date.now();

  const builder = await openRoomClient(roomWsUrl, roomId, {
    clientId: 'notice_builder',
    name: 'Bob',
    color: '#22c55e',
  });

  const globalObj = globalThis as unknown as {
    WebSocket?: unknown;
    IS_REACT_ACT_ENVIRONMENT?: boolean;
    confirm?: (message?: string) => boolean;
  };
  const originalWebSocket = globalObj.WebSocket;
  const originalActFlag = globalObj.IS_REACT_ACT_ENVIRONMENT;
  const originalConfirm = globalObj.confirm;
  globalObj.WebSocket = WebSocket;
  globalObj.IS_REACT_ACT_ENVIRONMENT = true;
  globalObj.confirm = () => true;

  const participant: Participant = {
    clientId: 'notice_client',
    name: 'Alice',
    color: '#3b82f6',
  };
  let roomApi: ReturnType<typeof useCoPromptRoom> | null = null;

  function Harness() {
    const room = useCoPromptRoom(roomId, participant, { wsUrl: roomWsUrl });
    roomApi = room;
    return React.createElement(Workspace, {
      messages: room.messages,
      marginComments: room.marginComments,
      config: room.config,
      participants: room.participants,
      currentParticipant: participant,
      viewedLeafId: room.viewedLeafId,
      isFollowingShared: room.isFollowingShared,
      notice: room.notice,
      onDismissNotice: room.dismissNotice,
      onSelectLocalBranch: room.setViewedLeaf,
      onSyncBranchToAll: room.setActiveLeaf,
      onPickWinner: room.pickWinner,
      onReturnToSharedBranch: room.returnToSharedBranch,
      onForkBranch: room.setViewedLeaf,
      onAddMarginComment: room.addMarginComment,
      onResolveMarginComment: room.resolveMarginComment,
      onRetryMessage: () => {},
      onDeleteMessage: room.deleteMessage,
      onDeleteBranch: room.deleteBranch,
      onClearHistory: room.clearHistory,
    });
  }

  async function flushUntil(label: string, check: () => boolean, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      if (check()) return;
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  let renderer: ReturnType<typeof TestRenderer.create> | null = null;
  const bannerNotice = () => renderer!.root.findByType(NoticeBanner).props.notice;

  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Harness));
    });
    await flushUntil(
      'mounted hook to join',
      () =>
        Boolean(roomApi?.connected) &&
        Boolean(roomApi!.participants.some((p) => p.clientId === 'notice_client'))
    );

    builder.send({ type: 'RUN_PROMPT', promptText: 'Shared notice prompt', activeLeafId: null });
    await until('shared notice turn', () => {
      const reply = builder.state.messages.find((m) => m.role === 'assistant');
      return (
        !builder.state.isGenerating &&
        builder.state.messages.length === 2 &&
        Boolean(reply) &&
        builder.isCleanReply(reply!)
      );
    });
    const sharedPrompt = builder.state.messages.find((m) => m.role === 'user');
    const sharedAnswer = builder.state.messages.find((m) => m.role === 'assistant');
    if (!sharedPrompt || !sharedAnswer) throw new Error('Shared notice turn was not created');

    builder.send({
      type: 'RUN_PROMPT',
      promptText: 'Forked notice prompt',
      activeLeafId: sharedPrompt.id,
    });
    await until(
      'forked notice turn',
      () =>
        !builder.state.isGenerating &&
        builder.state.messages.length === 4 &&
        builder.state.messages.filter(builder.isCleanReply).length === 2
    );
    const forkedPrompt = builder.state.messages.find((m) => m.content === 'Forked notice prompt');
    const forkedAnswer = builder.state.messages.find(
      (m) => m.role === 'assistant' && m.parentId === forkedPrompt?.id
    );
    if (!forkedPrompt || !forkedAnswer) throw new Error('Forked notice turn was not created');

    builder.send({ type: 'SET_ACTIVE_LEAF', leafId: sharedAnswer.id });
    await until(
      'room head on the shared turn',
      () => builder.state.config?.activeLeafId === sharedAnswer.id
    );

    // Delete the first fork through the real Workspace control while no one holds it.
    const forkBranchNumber =
      getAllBranchLeaves(builder.state.messages).findIndex((leaf) => leaf.id === forkedAnswer.id) + 1;
    if (forkBranchNumber < 1) throw new Error('The fork is not a branch tip');
    const forkTrashTitle = `Delete Branch #${forkBranchNumber} `;
    await flushUntil('branch delete control', () =>
      renderer!.root
        .findAllByType('button')
        .some((b) => (b.props.title || '').startsWith(forkTrashTitle))
    );
    const branchTrash = renderer!.root
      .findAllByType('button')
      .find((b) => (b.props.title || '').startsWith(forkTrashTitle))!;
    await act(async () => {
      branchTrash.props.onClick();
    });
    await until(
      'fork deleted through the Workspace control',
      () => !builder.state.messages.some((m) => m.id === forkedPrompt.id)
    );
    if (builder.state.messages.length !== 2) {
      throw new Error('The Workspace branch delete left the wrong messages');
    }
    if (builder.state.config?.activeLeafId !== sharedAnswer.id) {
      throw new Error('The Workspace branch delete moved the head');
    }

    // Build a second fork and have Bob hold it, so only the server can answer a delete.
    builder.send({
      type: 'RUN_PROMPT',
      promptText: 'Forked notice prompt',
      activeLeafId: sharedPrompt.id,
    });
    await until(
      'second fork',
      () =>
        !builder.state.isGenerating &&
        builder.state.messages.length === 4 &&
        builder.state.messages.filter(builder.isCleanReply).length === 2
    );
    const heldPrompt = builder.state.messages.find((m) => m.content === 'Forked notice prompt');
    const heldAnswer = builder.state.messages.find(
      (m) => m.role === 'assistant' && m.parentId === heldPrompt?.id
    );
    if (!heldPrompt || !heldAnswer) throw new Error('The held fork was not created');

    builder.send({ type: 'SET_ACTIVE_LEAF', leafId: sharedAnswer.id });
    await until(
      'room head back on the shared turn',
      () => builder.state.config?.activeLeafId === sharedAnswer.id
    );
    builder.send({ type: 'SET_VIEWED_LEAF', leafId: heldAnswer.id });
    await until(
      'builder viewing the held fork',
      () =>
        builder.state.participants.some(
          (p) => p.clientId === 'notice_builder' && p.viewedLeafId === heldAnswer.id
        )
    );

    await act(async () => {
      roomApi!.deleteBranch(heldAnswer.id);
    });
    await flushUntil('refusal banner', () => bannerNotice() === 'Bob is viewing that branch.');
    if (!JSON.stringify(renderer!.toJSON()).includes('Bob is viewing that branch.')) {
      throw new Error('The refusal did not render in the banner');
    }

    const dismiss = renderer!.root.findByType(NoticeBanner).findByType('button');
    await act(async () => {
      dismiss.props.onClick();
    });
    if (roomApi!.notice !== null || bannerNotice() !== null) {
      throw new Error('Dismiss did not clear the notice banner');
    }

    await act(async () => {
      roomApi!.deleteBranch(heldAnswer.id);
    });
    await flushUntil(
      'second refusal banner',
      () => roomApi!.notice === 'Bob is viewing that branch.'
    );
    const secondNotice = roomApi!.notice;

    let cleared = false;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      if (roomApi!.notice === null && bannerNotice() === null) {
        cleared = true;
        break;
      }
    }
    if (!cleared) throw new Error('The notice did not clear itself after its lifetime');
    if (
      !builder.state.messages.some((m) => m.id === heldPrompt.id) ||
      !builder.state.messages.some((m) => m.id === heldAnswer.id)
    ) {
      throw new Error(
        `The refused branch was deleted despite the viewer: ${JSON.stringify({
          secondNotice,
          head: builder.state.config?.activeLeafId,
          participants: builder.state.participants,
          messages: builder.state.messages.map((m) => ({
            id: m.id,
            role: m.role,
            content: m.content.slice(0, 24),
          })),
        })}`
      );
    }
    if (builder.state.config?.activeLeafId !== sharedAnswer.id) {
      throw new Error('The refused branch moved the room head');
    }

    console.log('✅ A real refusal reaches the mounted banner, Dismiss clears it, and it times out');
  } finally {
    try {
      if (renderer) {
        await act(async () => {
          renderer!.unmount();
        });
      }
    } finally {
      builder.ws.close();
      globalObj.WebSocket = originalWebSocket;
      globalObj.IS_REACT_ACT_ENVIRONMENT = originalActFlag;
      globalObj.confirm = originalConfirm;
    }
  }
}

// 17. A reload ignores its superseded socket and keeps the replacement connected
async function testReloadedSocketTakesOver(roomWsUrl: string) {
  console.log('\n--- 17. Testing a Reloaded Socket Takes Over Its Old Identity ---');
  const roomId = 'test-reload-identity-' + Date.now();
  const participant: Participant = {
    clientId: 'reload_client',
    name: 'Reloader',
    color: '#8b5cf6',
  };

  // The ownership rules are deterministic at the manager level; the socket test below
  // proves the server actually routes JOINs and closes through them.
  const identityRoomId = 'test-identity-rules-' + Date.now();
  const makeSocket = () =>
    ({ readyState: 1, send: () => {} } as unknown as WebSocket);
  const staleSocket = makeSocket();
  const ownerSocket = makeSocket();
  const identityParticipant: Participant = {
    clientId: 'same_identity',
    name: 'Same',
    color: '#3b82f6',
  };
  roomManager.joinRoom(identityRoomId, {
    ws: staleSocket,
    participant: { ...identityParticipant, viewedLeafId: 'branch_tip' },
    roomId: identityRoomId,
  });
  const replacedSocket = roomManager.joinRoom(identityRoomId, {
    ws: ownerSocket,
    participant: identityParticipant,
    roomId: identityRoomId,
  });
  if (replacedSocket !== staleSocket) {
    throw new Error('A replacement join did not report the superseded socket');
  }
  if (!roomManager.isCurrentConnection(identityRoomId, 'same_identity', ownerSocket)) {
    throw new Error('The replacement socket did not become the identity owner');
  }
  if (roomManager.isCurrentConnection(identityRoomId, 'same_identity', staleSocket)) {
    throw new Error('The superseded socket still owned the identity');
  }
  if (
    roomManager.getOrCreateRoom(identityRoomId).participants.get('same_identity')
      ?.participant.viewedLeafId !== 'branch_tip'
  ) {
    throw new Error('The replacement lost the previous viewed branch');
  }
  roomManager.leaveRoom(identityRoomId, 'same_identity', staleSocket);
  if (!roomManager.getOrCreateRoom(identityRoomId).participants.has('same_identity')) {
    throw new Error('A stale close removed the replacement owner');
  }
  roomManager.leaveRoom(identityRoomId, 'same_identity', ownerSocket);
  if (roomManager.getOrCreateRoom(identityRoomId).participants.has('same_identity')) {
    throw new Error('The owner close did not remove the participant');
  }
  console.log('✅ Connection ownership follows the socket, and an owner still leaves normally');

  async function connect(who: Participant, targetRoomId = roomId) {
    const ws = new WebSocket(roomWsUrl);
    const messages: any[] = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'JOIN_ROOM', roomId: targetRoomId, participant: who }));
    await until('reloaded client to join', () =>
      messages.some((m) => m.type === 'ROOM_STATE')
    );
    return { ws, messages };
  }

  const beforeReload = await connect(participant);
  const afterReload = await connect(participant);

  // Both sockets claim one identity; only the newer one may mutate the room. A late
  // JOIN from the superseded socket must not take the identity back.
  beforeReload.messages.length = 0;
  afterReload.messages.length = 0;
  beforeReload.ws.send(JSON.stringify({ type: 'JOIN_ROOM', roomId, participant }));
  await sleep(200);
  beforeReload.ws.send(
    JSON.stringify({
      type: 'SEND_MESSAGE',
      message: {
        parentId: null,
        role: 'user',
        authorName: 'Reloader',
        content: 'Ghost turn',
      },
    })
  );
  await sleep(300);
  if (
    afterReload.messages.some(
      (m) => m.type === 'MESSAGE_ADDED' && m.message.content === 'Ghost turn'
    )
  ) {
    throw new Error('A superseded socket was allowed to add a message');
  }

  // The old socket's close event must not remove the replacement from the room.
  beforeReload.ws.close();
  await sleep(300);
  afterReload.ws.send(
    JSON.stringify({
      type: 'SEND_MESSAGE',
      message: {
        parentId: null,
        role: 'user',
        authorName: 'Reloader',
        content: 'Live turn',
      },
    })
  );
  await until('the replacement socket to receive a room broadcast', () =>
    afterReload.messages.some(
      (m) => m.type === 'MESSAGE_ADDED' && m.message.content === 'Live turn'
    )
  );

  // A third socket reads the real room: the replacement must still be present, and
  // the superseded socket's message must never have landed.
  const observer = await connect({
    clientId: 'observer_client',
    name: 'Observer',
    color: '#14b8a6',
  });
  const roomState = observer.messages.find((m) => m.type === 'ROOM_STATE');
  if (!roomState) throw new Error('Observer did not receive the room state');
  if (!roomState.participants.some((p: Participant) => p.clientId === participant.clientId)) {
    throw new Error('The old socket close removed the replacement participant');
  }
  if (roomState.messages.some((m: MessageNode) => m.content === 'Ghost turn')) {
    throw new Error('A superseded socket message reached the room');
  }
  if (!roomState.messages.some((m: MessageNode) => m.content === 'Live turn')) {
    throw new Error('The replacement socket was not actually in the room');
  }

  // The replacement is the owner, so its own close must still be seen by the room.
  observer.messages.length = 0;
  afterReload.ws.close();
  await until('the observer to see the owner leave', () =>
    observer.messages.some(
      (m) =>
        m.type === 'PARTICIPANTS_UPDATED' &&
        !m.participants.some((p: Participant) => p.clientId === participant.clientId)
    )
  );
  observer.ws.close();

  // Joining another room from the same socket must drop the old membership, not leave
  // a ghost participant viewing the old room forever.
  const oldRoomId = 'test-rejoin-old-' + Date.now();
  const newRoomId = 'test-rejoin-new-' + Date.now();
  const moverParticipant: Participant = {
    clientId: 'room_mover',
    name: 'Mover',
    color: '#f59e0b',
  };
  const mover = await connect(moverParticipant, oldRoomId);
  const watcher = await connect(
    { clientId: 'room_watcher', name: 'Watcher', color: '#10b981' },
    oldRoomId
  );
  watcher.messages.length = 0;
  mover.ws.send(JSON.stringify({ type: 'JOIN_ROOM', roomId: newRoomId, participant: moverParticipant }));
  await until('the old room to drop the moving participant', () =>
    watcher.messages.some(
      (m) =>
        m.type === 'PARTICIPANTS_UPDATED' &&
        !m.participants.some((p: Participant) => p.clientId === moverParticipant.clientId)
    )
  );
  await until('the moving socket to receive the new room', () =>
    mover.messages.some((m) => m.type === 'ROOM_STATE' && m.roomId === newRoomId)
  );
  watcher.ws.close();
  mover.ws.close();

  console.log(
    '✅ A reloaded socket ignores the old connection and survives its close'
  );
  console.log('✅ A socket that joins a new room leaves no ghost participant behind');
}

// 18. A reconnecting viewer keeps its branch protected
async function testReconnectKeepsViewedBranch(roomWsUrl: string) {
  console.log('\n--- 18. Testing a Reconnecting Viewer Keeps Branch Protection ---');
  const roomId = 'test-reconnect-viewer-' + Date.now();

  const alice = await openRoomClient(roomWsUrl, roomId, {
    clientId: 'reconnect_a',
    name: 'Alice',
    color: '#3b82f6',
  });

  alice.send({ type: 'RUN_PROMPT', promptText: 'Shared prompt', activeLeafId: null });
  await until('shared answer', () => {
    const reply = alice.state.messages.find((m) => m.role === 'assistant');
    return (
      !alice.state.isGenerating &&
      alice.state.messages.length === 2 &&
      Boolean(reply) &&
      alice.isCleanReply(reply!)
    );
  });
  const sharedPrompt = alice.state.messages.find((m) => m.role === 'user');
  const sharedAnswer = alice.state.messages.find((m) => m.role === 'assistant');
  if (!sharedPrompt || !sharedAnswer) throw new Error('Shared turn was not created');

  alice.send({
    type: 'RUN_PROMPT',
    promptText: 'Forked prompt',
    activeLeafId: sharedPrompt.id,
  });
  await until(
    'forked answer',
    () =>
      !alice.state.isGenerating &&
      alice.state.messages.length === 4 &&
      alice.state.messages.filter(alice.isCleanReply).length === 2
  );
  const forkedPrompt = alice.state.messages.find((m) => m.content === 'Forked prompt');
  const forkedAnswer = alice.state.messages.find(
    (m) => m.role === 'assistant' && m.parentId === forkedPrompt?.id
  );
  if (!forkedPrompt || !forkedAnswer) throw new Error('Forked turn was not created');

  alice.send({ type: 'SET_ACTIVE_LEAF', leafId: sharedAnswer.id });
  await until(
    'head on the shared branch',
    () => alice.state.config?.activeLeafId === sharedAnswer.id
  );

  const bobParticipant: Participant = {
    clientId: 'reconnect_b',
    name: 'Bob',
    color: '#10b981',
  };
  const globalObj = globalThis as unknown as { WebSocket?: unknown };
  const originalWebSocket = globalObj.WebSocket;
  globalObj.WebSocket = WebSocket;

  let bobApi: ReturnType<typeof useCoPromptRoom> | null = null;
  let renderer: ReturnType<typeof TestRenderer.create> | null = null;

  function Bob({ who }: { who: Participant }) {
    const room = useCoPromptRoom(roomId, who, { wsUrl: roomWsUrl });
    bobApi = room;
    return null;
  }

  async function settle(label: string, check: () => boolean) {
    const started = Date.now();
    while (Date.now() - started < 15000) {
      if (check()) return;
      await act(async () => {
        await sleep(50);
      });
    }
    throw new Error(`Timed out waiting for ${label}`);
  }

  try {
    await act(async () => {
      renderer = TestRenderer.create(React.createElement(Bob, { who: bobParticipant }));
    });
    await settle(
      'Bob to receive the room',
      () => Boolean(bobApi?.connected) && bobApi!.messages.length === 4
    );
    await settle(
      'Bob to appear in Alice\'s room',
      () =>
        alice.state.participants.some((p) => p.clientId === bobParticipant.clientId)
    );

    await act(async () => {
      bobApi!.setViewedLeaf(forkedAnswer.id);
    });
    await until(
      'Alice to see Bob viewing the fork',
      () =>
        alice.state.participants.some(
          (p) => p.clientId === bobParticipant.clientId && p.viewedLeafId === forkedAnswer.id
        )
    );

    // A name change re-runs the hook's effect, giving Bob a new socket with the same
    // clientId. The new participant starts with no viewedLeafId on the server.
    const reconnected: Participant = { ...bobParticipant, name: 'Bob Reconnected' };
    await act(async () => {
      renderer!.update(React.createElement(Bob, { who: reconnected }));
    });
    await settle(
      'the reconnected viewer to be restored',
      () =>
        alice.state.participants.some(
          (p) =>
            p.clientId === bobParticipant.clientId &&
            p.name === 'Bob Reconnected' &&
            p.viewedLeafId === forkedAnswer.id
        )
    );

    alice.clearRefusals();
    alice.send({ type: 'DELETE_BRANCH', leafId: forkedAnswer.id });
    await until('refusal after the reconnect', () => alice.state.refusals.length > 0);
    const refusal = alice.state.refusals[alice.state.refusals.length - 1];
    if (!refusal.includes('Bob Reconnected is viewing that branch')) {
      throw new Error(`Reconnected viewer was not protected: ${refusal}`);
    }
    if (!alice.state.messages.some((m) => m.id === forkedAnswer.id)) {
      throw new Error('The reconnected viewer\'s branch was deleted');
    }

    console.log('✅ A reconnecting viewer re-announces the branch and still blocks deletion');
  } finally {
    if (renderer) {
      await act(async () => {
        renderer!.unmount();
      });
    }
    alice.ws.close();
    globalObj.WebSocket = originalWebSocket;
  }
}

// 16. Test the socket client's stream-error handling without a socket
function testSocketClientStreamErrors() {
  console.log('\n--- 16. Testing Socket Client Stream Errors ---');

  const state = createRoomClientState();
  const reply: MessageNode = {
    id: 'msg_stream_error_reply',
    parentId: null,
    role: 'assistant',
    authorName: 'Model A',
    content: '',
    isStreaming: true,
    createdAt: Date.now(),
  };
  applyRoomClientMessage(state, { type: 'MESSAGE_ADDED', message: reply });
  applyRoomClientMessage(state, {
    type: 'STREAM_CHUNK',
    messageId: reply.id,
    chunk: 'Partial text',
  });

  const partial = state.messages.find((m) => m.id === reply.id)!;
  if (!isCleanReplyMessage(state, partial)) {
    throw new Error('A streaming reply should be clean before it errors');
  }

  applyRoomClientMessage(state, {
    type: 'STREAM_ERROR',
    messageId: reply.id,
    error: 'boom',
  });
  const failed = state.messages.find((m) => m.id === reply.id)!;
  if (isCleanReplyMessage(state, failed)) {
    throw new Error('A partial-then-error reply was treated as clean');
  }
  if (!failed.content.includes('⚠️')) {
    throw new Error('The stream error was not appended to the reply');
  }

  const idless = createRoomClientState();
  const idlessReply: MessageNode = { ...reply, id: 'msg_idless_error_reply' };
  applyRoomClientMessage(idless, { type: 'MESSAGE_ADDED', message: idlessReply });
  applyRoomClientMessage(idless, { type: 'STREAM_ERROR', error: 'boom' });
  const idlessFailed = idless.messages.find((m) => m.id === idlessReply.id)!;
  if (isCleanReplyMessage(idless, idlessFailed)) {
    throw new Error('An error without a message id left the reply looking clean');
  }
  console.log('✅ Stream errors reject partial replies, with or without a message id');
}

// 19. Test the data cleanup script: hashed test rooms must not survive `npm run clean`
function testCleanDataScript() {
  console.log('\n--- 19. Testing the data cleanup script ---');

  // Filenames are a compatibility contract with rooms already on disk: pin exact names
  // instead of only checking that the writer and the cleanup script agree with each other.
  const pinnedNames: Array<[string, string, string]> = [
    [
      'hashed room',
      roomFileName('a/b'),
      'x_c14cddc033f64b9dea80ea675cf280a015e672516090a5626781153dc68fea11.json',
    ],
    [
      'hashed doc',
      docFileName('coprompt-room-a/b'),
      'x_1f8703fdf0551665edfe0e63f29986615e1c0dcb9162467151a7a4c47d2b6e34.bin',
    ],
    [
      'uppercase room',
      roomFileName('RoomA'),
      'x_165a1f2520bb310f9c9a7ac02b616003a1ca01c38e19d56c34c0177f0da13fca.json',
    ],
    ['canonical room', roomFileName('test-clean-canonical'), 'test-clean-canonical.json'],
    ['64-char room', roomFileName('a'.repeat(64)), `${'a'.repeat(64)}.json`],
    ['legacy room', legacyRoomFileName('a/b c'), 'a_b_c.json'],
    ['128-char doc', docFileName('a'.repeat(128)), `${'a'.repeat(128)}.bin`],
    ['legacy doc', legacyDocFileName('coprompt-room-a/b'), 'coprompt-room-a_b.bin'],
    ['doc file room', roomIdFromDocFile('coprompt-room-a b.bin.corrupt-1') ?? '', 'a b'],
  ];
  for (const [label, actual, expected] of pinnedNames) {
    if (actual !== expected) throw new Error(`${label} changed its on-disk name: ${actual}`);
  }
  if (!roomFileName('a'.repeat(65)).startsWith('x_')) {
    throw new Error('A 65-character room id no longer hashes');
  }
  if (!docFileName('a'.repeat(129)).startsWith('x_')) {
    throw new Error('A 129-character document name no longer hashes');
  }
  console.log('✅ Storage filenames keep their documented hashed/canonical contract');

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'coprompt-clean-'));
  const roomsDir = path.join(fixture, 'data', 'rooms');
  const docsDir = path.join(fixture, 'data', 'ydocs');
  const projectRoot = process.cwd();
  fs.mkdirSync(roomsDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });

  const scriptPath = path.resolve(projectRoot, 'scripts', 'clean-data.ts');
  // Canonical as a Yjs document name (<=128) but too long for a readable room JSON (>64).
  const longTestRoom = 'test-' + 'a'.repeat(70);
  const longLegacyTestRoom = 'test-' + 'b'.repeat(70);
  const writeRoom = (file: string, contents: string | { id: string }) =>
    fs.writeFileSync(
      path.join(roomsDir, file),
      typeof contents === 'string' ? contents : JSON.stringify(contents)
    );
  const writeDoc = (file: string) =>
    fs.writeFileSync(path.join(docsDir, file), Buffer.from([0, 0]));

  interface FixtureManifest {
    testRooms: string[];
    realRooms: string[];
    longRooms: string[];
    legacyLongRooms: string[];
    testDocs: string[];
    realDocs: string[];
    longDocs: string[];
    legacyLongDocs: string[];
  }

  try {
    // Create the hashed/plain artifacts with the real persistence code rather than a
    // copy of its naming rule: if storage naming changes, this fixture changes with it
    // and the cleanup script has to keep up or this section fails.
    const tsxCli = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const asModulePath = (target: string) => target.replace(/\\/g, '/');
    const writerCode = `
const fs = require('fs');
const path = require('path');
const { persistence } = require(${JSON.stringify(asModulePath(path.join(projectRoot, 'server', 'persistence.ts')))});
const { yjsPersistence } = require(${JSON.stringify(asModulePath(path.join(projectRoot, 'server', 'yjsPersistence.ts')))});
const Y = require(${JSON.stringify(asModulePath(path.join(projectRoot, 'node_modules', 'yjs')))});
const roomsDir = path.join(process.cwd(), 'data', 'rooms');
const docsDir = path.join(process.cwd(), 'data', 'ydocs');
const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
const manifest = { testRooms: [], realRooms: [], longRooms: [], legacyLongRooms: [], testDocs: [], realDocs: [], longDocs: [], legacyLongDocs: [] };
const saveRoom = (id, kind) => {
  const before = new Set(list(roomsDir));
  persistence.saveRoom(id, {}, [], [], '');
  manifest[kind + 'Rooms'].push(...list(roomsDir).filter((file) => !before.has(file)));
};
const saveDoc = (id, kind) => {
  const before = new Set(list(docsDir));
  const doc = new Y.Doc();
  yjsPersistence.bindState('coprompt-room-' + id, doc);
  doc.getText('systemPrompt').insert(0, 'fixture ' + id);
  yjsPersistence.flushAll();
  manifest[kind + 'Docs'].push(...list(docsDir).filter((file) => !before.has(file)));
};
saveRoom('test-clean-canonical', 'test');
saveRoom('test-clean-hashed/a b', 'test');
saveRoom('clean-fixture real', 'real');
saveRoom('clean-fixture/a b', 'real');
saveRoom(${JSON.stringify(longTestRoom)}, 'long');
saveRoom(${JSON.stringify(longLegacyTestRoom)}, 'legacyLong');
saveDoc('test-clean-canonical', 'test');
saveDoc('test-clean-hashed/a b', 'test');
saveDoc('clean-fixture real', 'real');
saveDoc('clean-fixture/a b', 'real');
saveDoc(${JSON.stringify(longTestRoom)}, 'long');
saveDoc(${JSON.stringify(longLegacyTestRoom)}, 'legacyLong');
console.log(JSON.stringify(manifest));
`;
    const manifest = JSON.parse(
      execFileSync(process.execPath, [tsxCli, '-e', writerCode], {
        cwd: fixture,
        encoding: 'utf-8',
      }).trim()
    ) as FixtureManifest;
    if (
      manifest.testRooms.length !== 2 ||
      manifest.realRooms.length !== 2 ||
      manifest.longRooms.length !== 1 ||
      manifest.legacyLongRooms.length !== 1 ||
      manifest.testDocs.length !== 2 ||
      manifest.realDocs.length !== 2 ||
      manifest.longDocs.length !== 1 ||
      manifest.legacyLongDocs.length !== 1
    ) {
      throw new Error(`Fixture writer produced an unexpected manifest: ${JSON.stringify(manifest)}`);
    }

    // States the writer never produces but recovery does: damaged and preserved files,
    // plus temp/corrupt variants beside a doc.
    const hashedRealRoom = manifest.realRooms.find((file) => file.startsWith('x_'));
    if (!hashedRealRoom) throw new Error('Fixture writer did not create a hashed real room');
    // The long room's JSON is hashed even though its Yjs name stays readable. It must
    // keep that document when its stored id cannot be read.
    const longRoomFile = manifest.longRooms[0];
    const longDocFile = manifest.longDocs[0];
    if (!longRoomFile.startsWith('x_') || longDocFile.startsWith('x_')) {
      throw new Error(`Long-room fixture used unexpected names: ${longRoomFile}, ${longDocFile}`);
    }
    writeRoom(longRoomFile, '{not json');
    // A room saved before hashing can have a readable legacy name even though its
    // current name is hashed; keeping that file must keep its document too.
    const legacyLongFile = legacyRoomFileName(longLegacyTestRoom);
    if (manifest.legacyLongRooms[0] === legacyLongFile) {
      throw new Error('The long legacy-room fixture was not written under its hashed name');
    }
    fs.renameSync(
      path.join(roomsDir, manifest.legacyLongRooms[0]),
      path.join(roomsDir, legacyLongFile)
    );
    writeRoom(legacyLongFile, '{not json');
    writeRoom('test-broken.json', '{not json');
    writeRoom('test-broken.json.corrupt-1', '{not json');
    writeRoom('test-state.json.foreign-1', { id: 'clean-fixture real' });
    writeRoom(`${hashedRealRoom}.corrupt-1`, '{not json');
    writeDoc('coprompt-room-test-broken.bin');
    writeDoc('coprompt-room-test-orphan.bin');
    writeDoc(`x_${'a'.repeat(64)}.bin`);
    writeDoc(`${manifest.testDocs[0]}.tmp`);
    writeDoc(`${manifest.testDocs[0]}.corrupt-9`);
    writeDoc(`${manifest.testDocs[0]}.replaced-1`);
    writeDoc(`${manifest.realDocs[0]}.tmp`);
    writeDoc(`${manifest.realDocs[0]}.replaced-1`);

    let refused = false;
    try {
      execFileSync(process.execPath, [tsxCli, scriptPath, '--all'], {
        cwd: fixture,
        stdio: 'pipe',
      });
    } catch {
      refused = true;
    }
    if (!refused) {
      throw new Error('The cleanup script deleted every room without --force');
    }

    const cleanOutput = execFileSync(process.execPath, [tsxCli, scriptPath], {
      cwd: fixture,
      encoding: 'utf-8',
    });

    const roomsLeft = fs.readdirSync(roomsDir).sort();
    const expectedRooms = [
      ...manifest.realRooms,
      ...manifest.longRooms,
      legacyLongFile,
      'test-broken.json',
      'test-broken.json.corrupt-1',
      'test-state.json.foreign-1',
      `${hashedRealRoom}.corrupt-1`,
    ].sort();
    if (roomsLeft.join('|') !== expectedRooms.join('|')) {
      throw new Error(`npm run clean left the wrong room files: ${roomsLeft.join(', ')}`);
    }

    const docsLeft = fs.readdirSync(docsDir).sort();
    const expectedDocs = [
      ...manifest.realDocs,
      ...manifest.longDocs,
      ...manifest.legacyLongDocs,
      'coprompt-room-test-broken.bin',
      `x_${'a'.repeat(64)}.bin`,
      `${manifest.realDocs[0]}.tmp`,
      `${manifest.realDocs[0]}.replaced-1`,
    ].sort();
    if (docsLeft.join('|') !== expectedDocs.join('|')) {
      throw new Error(`npm run clean left the wrong Yjs docs: ${docsLeft.join(', ')}`);
    }
    if (!cleanOutput.includes('could not be read')) {
      throw new Error('Cleanup did not report the room files it could not attribute');
    }
    if (!cleanOutput.includes('cannot be attributed to a test room')) {
      throw new Error('Cleanup did not report the Yjs docs it could not attribute');
    }
    console.log('✅ Real-writer hashed test rooms and their Yjs docs are cleaned; real rooms stay');
    console.log('✅ Unreadable backups stay with their Yjs doc and are reported, not guessed at');
    console.log('✅ A kept long-ID room keeps its canonical Yjs document, hashed or legacy');

    // A canonical legacy doc can belong to an unsafe room whose hashed room JSON is
    // unreadable; with no owner provable, cleanup must keep it and say why.
    const unknownRoomFile = `x_${'b'.repeat(64)}.json`;
    const ambiguousDoc = 'coprompt-room-test-a_b.bin';
    writeRoom(unknownRoomFile, '{not json');
    writeDoc(ambiguousDoc);
    const ambiguousOutput = execFileSync(process.execPath, [tsxCli, scriptPath], {
      cwd: fixture,
      encoding: 'utf-8',
    });
    if (!fs.existsSync(path.join(docsDir, ambiguousDoc))) {
      throw new Error('Cleanup deleted a legacy doc an unreadable hashed room could own');
    }
    if (!ambiguousOutput.includes('whose room file could not be read')) {
      throw new Error('Cleanup did not report a legacy doc with an unprovable owner');
    }
    console.log('✅ A legacy doc is kept while an unreadable hashed room could own it');

    execFileSync(process.execPath, [tsxCli, scriptPath, '--all', '--force'], {
      cwd: fixture,
      stdio: 'pipe',
    });
    if (fs.readdirSync(roomsDir).length !== 0 || fs.readdirSync(docsDir).length !== 0) {
      throw new Error('npm run clean:all did not remove every artifact');
    }
    console.log('✅ npm run clean:all still removes every room and Yjs doc');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

// 20. Test the legacy Yjs recovery tool: list, inspect, refuse, restore with backup
function testYjsRecoveryScript() {
  console.log('\n--- 20. Testing the legacy Yjs recovery tool ---');
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'coprompt-recover-'));
  const roomsDir = path.join(fixture, 'data', 'rooms');
  const docsDir = path.join(fixture, 'data', 'ydocs');
  const projectRoot = process.cwd();
  fs.mkdirSync(roomsDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });

  const tsxCli = path.join(projectRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const scriptPath = path.resolve(projectRoot, 'scripts', 'recover-yjs.ts');
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [tsxCli, scriptPath, ...args], {
      cwd: fixture,
      encoding: 'utf-8',
    });
  const runError = (...args: string[]): string => {
    try {
      run(...args);
    } catch (err) {
      const stderr = (err as { stderr?: Buffer | string }).stderr;
      return String(stderr ?? (err instanceof Error ? err.message : err));
    }
    return '';
  };

  // A room ID the server hashes, with a legacy sanitized document name beside it.
  const roomId = 'legacy room/a b';
  const legacyName = `coprompt-room-${roomId.replace(/[^a-zA-Z0-9_-]/g, '_')}.bin`;
  const targetName = docFileName(promptDocName(roomId));
  const legacyDoc = new Y.Doc();
  legacyDoc.getText('systemPrompt').insert(0, 'Recovered system instructions.');
  legacyDoc.getText('composer').insert(0, 'Recovered draft.');
  fs.writeFileSync(
    path.join(docsDir, legacyName),
    Buffer.from(Y.encodeStateAsUpdate(legacyDoc))
  );
  legacyDoc.destroy();
  // A hashed document has no owner in its name; the tool must say so.
  fs.writeFileSync(
    path.join(docsDir, `x_${'a'.repeat(64)}.bin`),
    Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))
  );
  // A document whose room has a saved file should say so instead of looking orphaned,
  // including when a long room's readable file predates the hashed scheme.
  fs.writeFileSync(
    path.join(roomsDir, 'saved-room.json'),
    JSON.stringify({ id: 'saved-room' })
  );
  fs.writeFileSync(
    path.join(docsDir, 'coprompt-room-saved-room.bin'),
    Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))
  );
  const longSavedRoom = 'saved-' + 'c'.repeat(70);
  fs.writeFileSync(
    path.join(roomsDir, legacyRoomFileName(longSavedRoom)),
    JSON.stringify({ id: longSavedRoom })
  );
  fs.writeFileSync(
    path.join(docsDir, docFileName(promptDocName(longSavedRoom))),
    Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))
  );

  try {
    const listed = run('--list');
    if (
      !listed.includes(legacyName) ||
      !listed.includes('no matching room file') ||
      !listed.includes('hashed name (owner unknown)') ||
      !listed.includes('room "saved-room" (room file present)') ||
      !listed.includes(`room "${longSavedRoom}" (room file present)`)
    ) {
      throw new Error('Recovery list did not identify the documents');
    }
    const inspected = run('--inspect', legacyName);
    if (!inspected.includes('Recovered system instructions.')) {
      throw new Error('Recovery inspect did not decode the document text');
    }
    if (fs.existsSync(path.join(docsDir, targetName))) {
      throw new Error('Inspect created the room document');
    }
    console.log('✅ Recovery lists and previews a legacy document without changing it');

    // An existing document is protected unless the operator asks to replace it.
    fs.writeFileSync(
      path.join(docsDir, targetName),
      Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))
    );
    const refused = runError('--room', roomId, '--doc', legacyName);
    if (!refused.includes('already has a document')) {
      throw new Error(`Recovery did not refuse an existing document: ${refused.trim()}`);
    }
    const stillEmpty = new Y.Doc();
    Y.applyUpdate(
      stillEmpty,
      new Uint8Array(fs.readFileSync(path.join(docsDir, targetName)))
    );
    if (stillEmpty.getText('systemPrompt').toString() !== '') {
      throw new Error('A refused restore changed the existing document');
    }
    stillEmpty.destroy();

    const restored = run('--room', roomId, '--doc', legacyName, '--replace');
    if (!restored.includes(targetName)) {
      throw new Error('Recovery did not report the restored document');
    }
    const restoredDoc = new Y.Doc();
    Y.applyUpdate(
      restoredDoc,
      new Uint8Array(fs.readFileSync(path.join(docsDir, targetName)))
    );
    if (
      restoredDoc.getText('systemPrompt').toString() !== 'Recovered system instructions.' ||
      restoredDoc.getText('composer').toString() !== 'Recovered draft.'
    ) {
      throw new Error('The restored document did not contain the legacy text');
    }
    restoredDoc.destroy();
    const backups = fs
      .readdirSync(docsDir)
      .filter((file) => file.startsWith(`${targetName}.replaced-`));
    if (backups.length !== 1) {
      throw new Error(`Recovery did not keep exactly one backup: ${backups.length}`);
    }
    const backupDoc = new Y.Doc();
    Y.applyUpdate(
      backupDoc,
      new Uint8Array(fs.readFileSync(path.join(docsDir, backups[0])))
    );
    if (backupDoc.getText('systemPrompt').toString() !== '') {
      throw new Error('The recovery backup did not preserve the replaced document');
    }
    backupDoc.destroy();
    if (!fs.existsSync(path.join(docsDir, legacyName))) {
      throw new Error('Recovery deleted the source document');
    }
    console.log('✅ Recovery refuses to overwrite, then restores with a backup');

    // A room with no current document is restored directly, source kept and no backup.
    const directDoc = new Y.Doc();
    directDoc.getText('systemPrompt').insert(0, 'Direct restore.');
    fs.writeFileSync(
      path.join(docsDir, 'coprompt-room-direct_source.bin'),
      Buffer.from(Y.encodeStateAsUpdate(directDoc))
    );
    directDoc.destroy();
    const directTargetName = docFileName(promptDocName('direct room'));
    const directOutput = run('--room', 'direct room', '--doc', 'coprompt-room-direct_source.bin');
    if (
      !directOutput.includes(directTargetName) ||
      !directOutput.includes('Stop the server before restoring') ||
      !fs.existsSync(path.join(docsDir, directTargetName))
    ) {
      throw new Error('Recovery did not restore a room with no current document');
    }
    if (
      fs
        .readdirSync(docsDir)
        .some((file) => file.startsWith(`${directTargetName}.replaced-`))
    ) {
      throw new Error('A first restore created a backup');
    }
    console.log('✅ Recovery restores a room with no current document and warns about a live server');

    // An unreadable file must be refused before anything is written.
    fs.writeFileSync(path.join(docsDir, 'broken.bin'), Buffer.from([0xff, 0xff, 0xff, 0xff]));
    const corrupt = runError('--room', 'clean-room', '--doc', 'broken.bin', '--replace');
    if (!corrupt.includes('not a readable Yjs document')) {
      throw new Error(`Recovery accepted an unreadable document: ${corrupt.trim()}`);
    }
    if (fs.existsSync(path.join(docsDir, docFileName(promptDocName('clean-room'))))) {
      throw new Error('A refused recovery created a target document');
    }
    const traversal = runError('--inspect', '../rooms/secret.json');
    if (!traversal.includes('not a path')) {
      throw new Error(`Recovery accepted a path outside data/ydocs: ${traversal.trim()}`);
    }
    console.log('✅ Recovery refuses unreadable files and paths outside data/ydocs');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

// 21. Saved-room discovery and safe deletion over HTTP
async function testRoomDiscoveryAndDeletion(roomWsUrl: string, yjsWsUrl: string, httpBase: string) {
  console.log('\n--- 21. Testing saved-room discovery & safe deletion ---');

  if (roomPath('a/b') !== '/room/a%2Fb' || decodeRoomId('a%2Fb') !== 'a/b') {
    throw new Error('Room URL encoding does not round-trip an id with a slash');
  }
  if (decodeRoomId('plain') !== 'plain' || decodeRoomId('100%') !== '100%') {
    throw new Error('Room id decoding changed a normal id or failed on a literal %');
  }
  console.log('✅ Room URLs encode a slash and decode it back to the same room id');

  const fetchRooms = async (): Promise<any[]> => {
    const res = await fetch(`${httpBase}/rooms`);
    if (!res.ok) throw new Error(`Room list returned ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.rooms)) throw new Error('Room list was not an array');
    return data.rooms;
  };

  const waitForParticipants = async (roomId: string, expected: number) => {
    const start = Date.now();
    while (Date.now() - start < 10000) {
      const room = (await fetchRooms()).find((entry) => entry.id === roomId);
      if (room && room.activeParticipants === expected) return;
      await sleep(100);
    }
    throw new Error(`Room ${roomId} never reported ${expected} active participant(s)`);
  };

  const roomId = 'test-discovery-' + Date.now();
  const roomFile = path.join(DATA_ROOMS_DIR, roomFileName(roomId));
  const docFile = path.join(DATA_YDOCS_DIR, docFileName(promptDocName(roomId)));

  // A normal visit creates and saves the room. Close the socket like a browser leaving.
  const creator = new WebSocket(roomWsUrl);
  await new Promise<void>((resolve, reject) => {
    creator.once('open', () => resolve());
    creator.once('error', reject);
  });
  creator.send(
    JSON.stringify({
      type: 'JOIN_ROOM',
      roomId,
      participant: { clientId: 'discovery_creator', name: 'Alice', color: '#3b82f6' },
    })
  );
  await sleep(300);
  creator.send(
    JSON.stringify({
      type: 'SEND_MESSAGE',
      message: {
        parentId: null,
        role: 'user',
        authorName: 'Alice',
        content: 'Saved room preview text',
      },
    })
  );
  await until('the room to be saved', () => fs.existsSync(roomFile));
  creator.close();

  const listed = (await fetchRooms()).find((entry) => entry.id === roomId);
  if (!listed) throw new Error('A saved room did not appear in the room list');
  if (listed.preview !== 'Saved room preview text') {
    throw new Error(`Room preview was wrong: ${JSON.stringify(listed.preview)}`);
  }
  if (listed.messageCount !== 1) {
    throw new Error(`Room list reported ${listed.messageCount} messages, expected 1`);
  }
  if (!(listed.updatedAt > 0)) throw new Error('Room list did not report a saved time');
  if (listed.activeParticipants !== 0) throw new Error('An empty room reported live participants');
  console.log('✅ A saved room appears with its prompt preview, message count and update time');

  // Someone joining the room must block deletion: their tab still holds the state.
  const viewer = new WebSocket(roomWsUrl);
  await new Promise<void>((resolve, reject) => {
    viewer.once('open', () => resolve());
    viewer.once('error', reject);
  });
  viewer.send(
    JSON.stringify({
      type: 'JOIN_ROOM',
      roomId,
      participant: { clientId: 'discovery_viewer', name: 'Bob', color: '#10b981' },
    })
  );
  await waitForParticipants(roomId, 1);
  const liveDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(roomId)}`, {
    method: 'DELETE',
  });
  const liveBody: any = await liveDelete.json();
  if (liveDelete.status !== 409 || !/still in this room/i.test(liveBody?.error || '')) {
    throw new Error(`Deleting a live room was not refused: ${liveDelete.status} ${JSON.stringify(liveBody)}`);
  }
  if (!fs.existsSync(roomFile)) throw new Error('A refused delete still removed the room file');
  console.log('✅ Deletion is refused while a client is inside the room');

  // The shared prompt document is part of the room and must go with it.
  const ydoc = new Y.Doc();
  const yProvider = new WebsocketProvider(yjsWsUrl, promptDocName(roomId), ydoc, {
    WebSocketPolyfill: WebSocket as any,
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Yjs provider did not sync')), 5000);
    yProvider.once('sync', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  ydoc.getText('prompt').insert(0, 'Shared prompt that must be deleted');
  await until('the shared prompt file to be saved', () => fs.existsSync(docFile));
  yProvider.destroy();

  viewer.close();
  await waitForParticipants(roomId, 0);

  const deleted = await fetch(`${httpBase}/rooms/${encodeURIComponent(roomId)}`, {
    method: 'DELETE',
  });
  const deleteBody: any = await deleted.json();
  if (deleted.status !== 200) {
    throw new Error(`Deleting an empty room failed: ${deleted.status} ${JSON.stringify(deleteBody)}`);
  }
  if (!Array.isArray(deleteBody.removed) || deleteBody.removed.length < 2) {
    throw new Error(`Delete did not report the room and prompt files: ${JSON.stringify(deleteBody)}`);
  }
  if (fs.existsSync(roomFile)) throw new Error('The saved room file still exists after delete');
  if (fs.existsSync(docFile)) throw new Error('The shared prompt file still exists after delete');
  if ((await fetchRooms()).some((entry) => entry.id === roomId)) {
    throw new Error('A deleted room still appears in the room list');
  }
  const secondDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(roomId)}`, {
    method: 'DELETE',
  });
  if (secondDelete.status !== 404) {
    throw new Error(`Deleting a missing room returned ${secondDelete.status}, expected 404`);
  }
  console.log('✅ Deleting an empty room removes its JSON and shared prompt, and a repeat says 404');

  // Rooms saved before the hashed naming scheme are still listed and can be deleted.
  const legacyId = `test/discovery-legacy-${Date.now()}`;
  const legacyFile = path.join(DATA_ROOMS_DIR, legacyRoomFileName(legacyId));
  fs.writeFileSync(
    legacyFile,
    JSON.stringify({
      id: legacyId,
      config: { ...DEFAULT_CONFIG },
      messages: [
        {
          id: 'legacy_prompt',
          parentId: null,
          role: 'user',
          authorName: 'Alice',
          content: 'Legacy saved room',
          createdAt: Date.now(),
        },
      ],
      marginComments: [],
    })
  );
  const legacyListed = (await fetchRooms()).find((entry) => entry.id === legacyId);
  if (!legacyListed || legacyListed.preview !== 'Legacy saved room') {
    throw new Error('A room under its legacy sanitized filename was not listed');
  }
  const legacyDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(legacyId)}`, {
    method: 'DELETE',
  });
  if (legacyDelete.status !== 200 || fs.existsSync(legacyFile)) {
    throw new Error(`Deleting a legacy room failed: ${legacyDelete.status}`);
  }
  console.log('✅ A legacy-named room is listed and deleted by its stored id');

  // Unreadable room files are never listed, and a direct delete must not remove them.
  const brokenId = 'test-discovery-broken-' + Date.now();
  const brokenFile = path.join(DATA_ROOMS_DIR, roomFileName(brokenId));
  fs.writeFileSync(brokenFile, '{ this is not room JSON');
  if ((await fetchRooms()).some((entry) => entry.id === brokenId)) {
    throw new Error('An unreadable room file was listed as a room');
  }
  const brokenDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(brokenId)}`, {
    method: 'DELETE',
  });
  const brokenBody: any = await brokenDelete.json();
  if (brokenDelete.status !== 409 || !fs.existsSync(brokenFile)) {
    throw new Error(
      `Deleting an unreadable room file was not refused: ${brokenDelete.status} ${JSON.stringify(brokenBody)}`
    );
  }
  fs.unlinkSync(brokenFile);
  console.log('✅ Unreadable room files are not listed and are never deleted unverified');

  // An id can never be used to escape data/rooms.
  const guardFile = path.join(process.cwd(), `tmp-delete-guard-${Date.now()}.txt`);
  fs.writeFileSync(guardFile, 'keep me');
  const traversalId = `../${path.basename(guardFile, '.txt')}`;
  const traversal = await fetch(`${httpBase}/rooms/${encodeURIComponent(traversalId)}`, {
    method: 'DELETE',
  });
  if (traversal.status !== 404 || !fs.existsSync(guardFile)) {
    throw new Error(`A traversal-shaped room id deleted a file outside data/rooms (${traversal.status})`);
  }
  fs.unlinkSync(guardFile);
  console.log('✅ A traversal-shaped room id cannot delete a file outside data/rooms');

  // Only the CoPrompt page's host may use the room API. Another website is refused
  // before any method runs; the app itself may use another port of the same host.
  const evilOrigin = 'https://evil.example';
  const evilList = await fetch(`${httpBase}/rooms`, { headers: { Origin: evilOrigin } });
  if (evilList.status !== 403) {
    throw new Error(`A cross-host room list was not refused: ${evilList.status}`);
  }
  const evilPreflight = await fetch(`${httpBase}/rooms/any`, {
    method: 'OPTIONS',
    headers: { Origin: evilOrigin, 'Access-Control-Request-Method': 'DELETE' },
  });
  if (evilPreflight.status !== 403) {
    throw new Error(`A cross-host delete preflight was not refused: ${evilPreflight.status}`);
  }
  const evilShutdown = await fetch(`${httpBase}/shutdown`, {
    method: 'POST',
    headers: { Origin: evilOrigin },
  });
  if (evilShutdown.status !== 403) {
    throw new Error(`A cross-host shutdown was not refused: ${evilShutdown.status}`);
  }
  const sameHost = await fetch(`${httpBase}/rooms`, {
    headers: { Origin: 'http://localhost:4242' },
  });
  if (!sameHost.ok || sameHost.headers.get('access-control-allow-origin') !== 'http://localhost:4242') {
    throw new Error('A page on the same host but another port could not read the room list');
  }
  console.log('✅ The room API refuses other hosts and allows this host on any port');

  // The saved temp file of a canonical room must survive deleting an unsafe-id room
  // whose legacy name happens to be that canonical room.
  const unsafeId = `test/discovery-tmp-${Date.now()}`;
  const canonicalId = legacyRoomFileName(unsafeId).replace(/\.json$/, '');
  const roomConfig = { ...DEFAULT_CONFIG };
  persistence.saveRoom(unsafeId, roomConfig, [], []);
  persistence.saveRoom(canonicalId, roomConfig, [], []);
  const canonicalTmp = path.join(DATA_ROOMS_DIR, `${roomFileName(canonicalId)}.tmp`);
  fs.writeFileSync(canonicalTmp, 'belongs to the canonical room');
  const unsafeDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(unsafeId)}`, {
    method: 'DELETE',
  });
  if (unsafeDelete.status !== 200) {
    throw new Error(`Deleting an unsafe-id room failed: ${unsafeDelete.status}`);
  }
  if (!fs.existsSync(canonicalTmp)) {
    throw new Error("Deleting an unsafe-id room removed another room's temp save");
  }
  fs.unlinkSync(canonicalTmp);
  const canonicalDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(canonicalId)}`, {
    method: 'DELETE',
  });
  if (canonicalDelete.status !== 200) {
    throw new Error(`Cleaning up the canonical test room failed: ${canonicalDelete.status}`);
  }
  console.log("✅ Deleting a room cannot remove another room's temp save");

  // A preserved unreadable backup stays on disk, and the response says so.
  const keptId = 'test-discovery-kept-' + Date.now();
  persistence.saveRoom(keptId, roomConfig, [], []);
  const backupFile = path.join(DATA_ROOMS_DIR, `${roomFileName(keptId)}.corrupt-123456`);
  fs.writeFileSync(backupFile, 'unreadable backup');
  const keptDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(keptId)}`, {
    method: 'DELETE',
  });
  const keptBody: any = await keptDelete.json();
  if (
    keptDelete.status !== 200 ||
    !Array.isArray(keptBody.kept) ||
    !keptBody.kept.includes(path.basename(backupFile)) ||
    !fs.existsSync(backupFile)
  ) {
    throw new Error(`A preserved backup was not kept and reported: ${JSON.stringify(keptBody)}`);
  }
  fs.unlinkSync(backupFile);
  console.log('✅ A preserved unreadable backup is kept and reported, never deleted silently');

  // A room id long enough to be hashed can still be deleted; list and delete agree.
  const longId = `test-${'a'.repeat(300)}-${Date.now()}`;
  persistence.saveRoom(longId, roomConfig, [], []);
  const longDelete = await fetch(`${httpBase}/rooms/${encodeURIComponent(longId)}`, {
    method: 'DELETE',
  });
  if (longDelete.status !== 200) {
    throw new Error(`A long room id listed by the server could not be deleted: ${longDelete.status}`);
  }
  console.log('✅ A long room id listed by the server can be deleted');
}

async function main() {
  const TEST_PORT = await getAvailablePort();
  const roomWsUrl = `ws://localhost:${TEST_PORT}/ws`;
  const yjsWsUrl = `ws://localhost:${TEST_PORT}/yjs`;

  console.log('🚀 Launching test CoPrompt server on port', TEST_PORT);

  const serverProc = spawn('npx', ['tsx', 'server/index.ts'], {
    // Blank the provider keys (an empty var still shadows .env.local) so every prompt in
    // the suite takes the local demo stream and no test can spend the owner's credits.
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      COPROMPT_DEMO_STREAM: 'true',
      OPENROUTER_API_KEY: '',
      GOOGLE_AI_API_KEY: '',
      GEMINI_API_KEY: '',
    },
    shell: true,
    // On POSIX, killProcessTree stops the server with a negative PID, so the shell
    // and every child it starts must share one process group. Windows uses taskkill /T.
    detached: process.platform !== 'win32',
  });

  serverProc.stdout.on('data', () => {});
  serverProc.stderr.on('data', () => {});

  // Wait for server to be ready
  const serverReady = await waitForServerReady(`http://localhost:${TEST_PORT}/health`, 10000);
  if (!serverReady) {
    killProcessTree(serverProc.pid);
    throw new Error('Server failed to start on port ' + TEST_PORT);
  }
  console.log('✅ Test server ready on port', TEST_PORT);

  const dataBefore = snapshotDataFiles();
  let testError: unknown = null;

  try {
    await testMultiplayerAndYjs(roomWsUrl, yjsWsUrl);
    await testWhisperAndContextAssembly();
    await testMarginCommentsThreadAndRevival(roomWsUrl);
    await testBranchSwitchingAndCompareMode();
    await testDemoStreamAndPricing();
    await testYjsPersistenceRoundTrip();
    await testInterruptedStreamRecovery();
    await testModelSelectAndClearDuringGeneration();
    await testSeedAndMarkdownExport();
    await testProviderAwareModelGating();
    await testTurnDeletion();
    await testBranchCreationAndDeletionOverWs(roomWsUrl);
    await testTwoClientBranchDeleteRefusal(roomWsUrl);
    await testNoticeBannerAndDismissal();
    await testNoticeReachesTheBanner(roomWsUrl);
    testSocketClientStreamErrors();
    await testReloadedSocketTakesOver(roomWsUrl);
    await testReconnectKeepsViewedBranch(roomWsUrl);
    testCleanDataScript();
    testYjsRecoveryScript();
    await testRoomDiscoveryAndDeletion(
      roomWsUrl,
      yjsWsUrl,
      `http://localhost:${TEST_PORT}`
    );
  } catch (err) {
    testError = err;
  } finally {
    killProcessTree(serverProc.pid);
    // Give the server a moment to finish any pending writes before we sweep files.
    await new Promise((resolve) => setTimeout(resolve, 400));
    const removed = cleanupNewDataFiles(dataBefore);
    if (removed > 0) {
      console.log(`\n🧹 Removed ${removed} test artifact file(s) from data/`);
    }
  }

  if (testError) throw testError;
  console.log('\n🎉 ALL AUTOMATED VERIFICATION TESTS PASSED SUCCESSFULLY!\n');
  process.exit(0);
}

async function waitForServerReady(url: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return true;
    } catch {
      // wait and retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// 1. Test multiplayer presence, Yjs collaborative editing, and persistence
async function testMultiplayerAndYjs(roomWsUrl: string, yjsWsUrl: string) {
  console.log('\n--- 1. Testing Multiplayer Presence & Yjs Sync ---');
  const roomId = 'test-multiplayer-' + Date.now();

  const wsA = new WebSocket(roomWsUrl);
  const wsB = new WebSocket(roomWsUrl);

  await Promise.all([
    new Promise<void>((resolve) => wsA.once('open', resolve)),
    new Promise<void>((resolve) => wsB.once('open', resolve)),
  ]);

  const pA = { clientId: 'user_a', name: 'Alice', color: '#3b82f6' };
  const pB = { clientId: 'user_b', name: 'Bob', color: '#10b981' };

  let bParticipants: any[] = [];
  wsB.on('message', (raw) => {
    const data = JSON.parse(raw.toString());
    if (data.type === 'PARTICIPANTS_UPDATED' || data.type === 'ROOM_STATE') {
      bParticipants = data.participants;
    }
  });

  wsA.send(JSON.stringify({ type: 'JOIN_ROOM', roomId, participant: pA }));
  wsB.send(JSON.stringify({ type: 'JOIN_ROOM', roomId, participant: pB }));

  await new Promise((r) => setTimeout(r, 600));

  if (bParticipants.length < 2) {
    throw new Error(`Presence check failed: ${JSON.stringify(bParticipants)}`);
  }
  console.log('✅ Presence verified: Bob sees Alice and himself in participant list');

  // Test Yjs CRDT doc sync
  const docA = new Y.Doc();
  const docB = new Y.Doc();
  const provA = new WebsocketProvider(yjsWsUrl, `coprompt-room-${roomId}`, docA, {
    WebSocketPolyfill: WebSocket as any,
  });
  const provB = new WebsocketProvider(yjsWsUrl, `coprompt-room-${roomId}`, docB, {
    WebSocketPolyfill: WebSocket as any,
  });

  provA.awareness.setLocalStateField('user', pA);
  provB.awareness.setLocalStateField('user', pB);

  await new Promise((r) => setTimeout(r, 800));

  const statesB = Array.from(provB.awareness.getStates().values());
  const namesInB = statesB.map((s: any) => s.user?.name).filter(Boolean);
  if (!namesInB.includes('Alice')) {
    throw new Error('Yjs Awareness failed to sync user A to user B');
  }
  console.log('✅ Yjs Awareness live multi-cursor presence verified');

  const sysA = docA.getText('systemPrompt');
  const sysB = docB.getText('systemPrompt');
  sysA.insert(0, 'You are an AI coding assistant.');

  await new Promise((r) => setTimeout(r, 600));
  if (sysB.toString() !== 'You are an AI coding assistant.') {
    throw new Error(`CRDT sync failed: expected "You are an AI coding assistant.", got "${sysB.toString()}"`);
  }
  console.log('✅ Yjs Collaborative CRDT text sync verified');

  provA.destroy();
  provB.destroy();
  docA.destroy();
  docB.destroy();
  wsA.close();
  wsB.close();
}

// 2. Test Whisper Isolation & Context Assembly
async function testWhisperAndContextAssembly() {
  console.log('\n--- 2. Testing Whisper Isolation & Context Assembly ---');
  const messages: MessageNode[] = [
    {
      id: 'm1',
      parentId: null,
      role: 'user',
      authorName: 'Alice',
      authorColor: '#3b82f6',
      content: 'Write a python quicksort function.',
      createdAt: 1000,
    },
    {
      id: 'w1',
      parentId: 'm1',
      role: 'whisper',
      authorName: 'Bob',
      authorColor: '#10b981',
      content: 'Make sure it includes type hints and docstrings.',
      createdAt: 1010,
    },
    {
      id: 'm2',
      parentId: 'm1',
      role: 'assistant',
      authorName: 'google/gemini-2.5-pro',
      content: 'def quicksort(arr: list[int]) -> list[int]: ...',
      createdAt: 1020,
    },
    {
      id: 'w2',
      parentId: 'm2',
      role: 'whisper',
      authorName: 'Alice',
      authorColor: '#3b82f6',
      content: 'Looks good! Let us ask for tests next.',
      createdAt: 1030,
    },
  ];

  const systemPrompt = 'Respond concisely.';
  const llmContext = assembleLlmContext(messages, 'm2', systemPrompt);

  console.log('Assembled LLM messages count:', llmContext.length);
  // Verify system message is at the top
  if (llmContext[0]?.role !== 'system' || llmContext[0]?.content !== systemPrompt) {
    throw new Error('LLM Context missing system prompt at index 0');
  }

  // Verify that NO whisper message is sent to LLM
  const hasWhisper = llmContext.some((m: any) => m.role === 'whisper' || m.content.includes('type hints'));
  if (hasWhisper) {
    throw new Error('Whisper message leaked into LLM context!');
  }

  // Verify user and assistant are correctly included
  if (llmContext.length !== 3) {
    throw new Error(`Expected 3 messages (system, user, assistant), got ${llmContext.length}`);
  }
  if (llmContext[1].role !== 'user' || llmContext[2].role !== 'assistant') {
    throw new Error('Message roles mismatch in LLM context');
  }
  console.log('✅ Strict Whisper Isolation verified: Whispers completely excluded from LLM context');
}

// 3. Test Margin Comments Threading & Revival
async function testMarginCommentsThreadAndRevival(roomWsUrl: string) {
  console.log('\n--- 3. Testing Margin Comments Threading & Reopening ---');
  const roomId = 'test-comments-' + Date.now();
  const ws = new WebSocket(roomWsUrl);
  await new Promise<void>((res) => ws.once('open', res));

  const receivedComments: MarginComment[] = [];
  const resolvedStatuses: Record<string, boolean> = {};

  ws.on('message', (raw) => {
    const data = JSON.parse(raw.toString());
    if (data.type === 'MARGIN_COMMENT_ADDED') {
      receivedComments.push(data.comment);
    } else if (data.type === 'MARGIN_COMMENT_RESOLVED') {
      resolvedStatuses[data.commentId] = data.resolved;
    }
  });

  ws.send(
    JSON.stringify({
      type: 'JOIN_ROOM',
      roomId,
      participant: { clientId: 'tester', name: 'Tester', color: '#f59e0b' },
    })
  );

  await new Promise((r) => setTimeout(r, 300));

  // Add root comment
  ws.send(
    JSON.stringify({
      type: 'ADD_MARGIN_COMMENT',
      comment: {
        messageId: 'msg_target',
        parentCommentId: null,
        authorName: 'Alice',
        authorColor: '#3b82f6',
        text: 'Should we add error handling here?',
      },
    })
  );

  await new Promise((r) => setTimeout(r, 400));
  if (receivedComments.length !== 1 || receivedComments[0].parentCommentId !== null) {
    throw new Error('Failed to create root margin comment');
  }
  const rootId = receivedComments[0].id;
  console.log('✅ Created root comment thread with ID:', rootId);

  // Add nested reply to thread
  ws.send(
    JSON.stringify({
      type: 'ADD_MARGIN_COMMENT',
      comment: {
        messageId: 'msg_target',
        parentCommentId: rootId,
        authorName: 'Bob',
        authorColor: '#10b981',
        text: 'Yes, try/catch with fallback.',
      },
    })
  );

  await new Promise((r) => setTimeout(r, 400));
  if ((receivedComments.length as number) !== 2 || receivedComments[1].parentCommentId !== rootId) {
    throw new Error('Failed to create reply linked to parentCommentId');
  }
  console.log('✅ Created nested thread reply linked to parent root ID');

  // Resolve comment
  ws.send(
    JSON.stringify({
      type: 'RESOLVE_MARGIN_COMMENT',
      commentId: rootId,
      resolved: true,
    })
  );

  await new Promise((r) => setTimeout(r, 400));
  if (Boolean(resolvedStatuses[rootId]) !== true) {
    throw new Error('Failed to mark margin comment resolved');
  }
  console.log('✅ Resolved root comment thread');

  // Reopen / Revive comment
  ws.send(
    JSON.stringify({
      type: 'RESOLVE_MARGIN_COMMENT',
      commentId: rootId,
      resolved: false,
    })
  );

  await new Promise((r) => setTimeout(r, 400));
  if (Boolean(resolvedStatuses[rootId]) !== false) {
    throw new Error('Failed to revive resolved margin comment');
  }
  console.log('✅ Revived resolved margin comment thread back to active');

  ws.close();
}

// 4. Test Branch Switching & Compare Mode
async function testBranchSwitchingAndCompareMode() {
  console.log('\n--- 4. Testing Branch Switching & Tree Traversal ---');
  const messages: MessageNode[] = [
    { id: 'm1', parentId: null, role: 'user', authorName: 'Alice', content: 'Prompt 1', createdAt: 1 },
    { id: 'm2', parentId: 'm1', role: 'assistant', authorName: 'Gemini', content: 'Response 1', createdAt: 2 },
    // Branch A
    { id: 'm3_a', parentId: 'm2', role: 'user', authorName: 'Alice', content: 'Direction A', createdAt: 3 },
    { id: 'm4_a', parentId: 'm3_a', role: 'assistant', authorName: 'Claude', content: 'Output A', createdAt: 4 },
    // Branch B (forked from m2)
    { id: 'm3_b', parentId: 'm2', role: 'user', authorName: 'Bob', content: 'Direction B', createdAt: 5 },
    { id: 'm4_b', parentId: 'm3_b', role: 'assistant', authorName: 'GPT-4o', content: 'Output B', createdAt: 6 },
  ];

  const branchAPath = getActiveBranchPath(messages, 'm4_a');
  const branchBPath = getActiveBranchPath(messages, 'm4_b');

  const branchAIds = branchAPath.map((m) => m.id);
  const branchBIds = branchBPath.map((m) => m.id);

  if (JSON.stringify(branchAIds) !== JSON.stringify(['m1', 'm2', 'm3_a', 'm4_a'])) {
    throw new Error(`Branch A traversal mismatch: ${JSON.stringify(branchAIds)}`);
  }
  if (JSON.stringify(branchBIds) !== JSON.stringify(['m1', 'm2', 'm3_b', 'm4_b'])) {
    throw new Error(`Branch B traversal mismatch: ${JSON.stringify(branchBIds)}`);
  }
  console.log('✅ Tree branching traversal cleanly extracts distinct fork paths');

  // Test Compare Mode message handling
  const compareMessages: MessageNode[] = [
    { id: 'user_prompt', parentId: null, role: 'user', authorName: 'Alice', content: 'Explain monads', createdAt: 10 },
    {
      id: 'resp_model_a',
      parentId: 'user_prompt',
      role: 'assistant',
      authorName: 'Model A',
      modelId: 'google/gemini-2.5-flash',
      compareGroupId: 'cmp_123',
      content: 'A monad is a design pattern...',
      createdAt: 11,
    },
    {
      id: 'resp_model_b',
      parentId: 'user_prompt',
      role: 'assistant',
      authorName: 'Model B',
      modelId: 'anthropic/claude-3.5-sonnet',
      compareGroupId: 'cmp_123',
      content: 'In functional programming, monads are...',
      createdAt: 12,
    },
  ];

  // If winner chosen is Model B:
  const chosenPath = getActiveBranchPath(compareMessages, 'resp_model_b');
  const chosenIds = chosenPath.map((m) => m.id);
  if (JSON.stringify(chosenIds) !== JSON.stringify(['user_prompt', 'resp_model_b'])) {
    throw new Error(`Compare winner selection traversal failed: ${JSON.stringify(chosenIds)}`);
  }
  console.log('✅ Compare mode winner selection verified: only chosen model branch continues in active path');

  // Arriving first must not count as a pick; only an explicit selection records one.
  const pickRoomId = 'test-compare-pick-' + Date.now();
  const prompt = roomManager.addMessage(pickRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Explain monads',
  });
  const modelA = roomManager.addMessage(pickRoomId, {
    parentId: prompt.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    compareGroupId: 'cmp_pick',
    content: 'A monad is a design pattern...',
  });
  const modelB = roomManager.addMessage(pickRoomId, {
    parentId: prompt.id,
    role: 'assistant',
    authorName: 'Model B',
    modelId: 'anthropic/claude-3.5-sonnet',
    compareGroupId: 'cmp_pick',
    content: 'In functional programming, monads are...',
  });
  const pickRoom = roomManager.getOrCreateRoom(pickRoomId);

  if (pickRoom.config.activeLeafId !== modelA.id) {
    throw new Error('Compare head should advance to the first response that arrives');
  }
  if (Object.keys(pickRoom.config.comparePicks || {}).length > 0) {
    throw new Error('Arrival order must not be recorded as a winner pick');
  }

  // Moving the head onto a compare branch is not a pick; only the explicit flag records one.
  roomManager.setActiveLeaf(pickRoomId, modelA.id);
  if (pickRoom.config.comparePicks?.cmp_pick) {
    throw new Error('Moving the room head recorded a winner without an explicit pick');
  }

  roomManager.setActiveLeaf(pickRoomId, modelB.id, true);
  if (pickRoom.config.activeLeafId !== modelB.id) {
    throw new Error('Picking a winner did not move the room head');
  }
  if (pickRoom.config.comparePicks?.cmp_pick !== modelB.id) {
    throw new Error(`Explicit compare pick was not recorded: ${JSON.stringify(pickRoom.config.comparePicks)}`);
  }
  console.log('✅ Compare head advance is not a winner; only an explicit pick is recorded');
}

// 5. Test keyless demo streaming and approximate pricing math
async function testDemoStreamAndPricing() {
  console.log('\n--- 5. Testing Demo Stream & Cost Estimation ---');
  const roomId = 'test-demo-' + Date.now();

  const content = await streamSingleModelResponse({
    roomId,
    authorName: 'Tester',
    promptText: 'Explain CRDTs in one sentence.',
    modelId: 'google/gemini-2.5-flash',
    temperature: 0.7,
    systemPrompt: 'Be concise.',
    demo: true,
  });

  if (!content || content.trim().length === 0) {
    throw new Error('Demo stream produced no content');
  }

  const room = roomManager.getOrCreateRoom(roomId);
  const assistant = room.messages.find((m) => m.role === 'assistant');
  if (!assistant || !assistant.isDemo) {
    throw new Error('Demo assistant message missing isDemo flag');
  }
  if (!assistant.usage || assistant.usage.completionTokens <= 0 || assistant.usage.totalTokens <= 0) {
    throw new Error(`Demo stream usage not recorded: ${JSON.stringify(assistant.usage)}`);
  }
  console.log('✅ Demo stream emitted content, flagged isDemo, and recorded estimated usage');

  // Abort before the first chunk should leave the response empty instead of streaming
  const controller = new AbortController();
  controller.abort();
  const abortedContent = await streamSingleModelResponse({
    roomId: 'test-demo-abort-' + Date.now(),
    authorName: 'Tester',
    promptText: 'This should never stream.',
    modelId: 'google/gemini-2.5-flash',
    temperature: 0.7,
    demo: true,
    abortSignal: controller.signal,
  });
  if (abortedContent !== '') {
    throw new Error(`Aborted demo stream should be empty, got ${abortedContent.length} chars`);
  }
  console.log('✅ Aborted demo stream stops immediately and persists empty content');

  const flashCost = estimateCostUsd('google/gemini-2.5-flash', 1_000_000, 1_000_000);
  if (flashCost === null || Math.abs(flashCost - 2.8) > 1e-6) {
    throw new Error(`Pricing math mismatch for gemini flash: ${flashCost}`);
  }
  if (estimateCostUsd('custom/unknown-model', 1000, 1000) !== null) {
    throw new Error('Unknown model should not have a price estimate');
  }
  console.log('✅ Approximate pricing verified (1M in + 1M out gemini-flash = $2.80; unknown model unpriced)');

  // Demo replies must be excluded from live spend but still tracked separately
  const summary = summarizeUsage([
    {
      id: 'live_1',
      parentId: null,
      role: 'assistant',
      authorName: 'google/gemini-3.1-flash-lite',
      modelId: 'google/gemini-3.1-flash-lite',
      content: 'live reply',
      createdAt: 1,
      usage: { promptTokens: 1000, completionTokens: 1000, totalTokens: 2000 },
    },
    {
      id: 'demo_1',
      parentId: null,
      role: 'assistant',
      authorName: 'google/gemini-3.1-flash-lite',
      modelId: 'google/gemini-3.1-flash-lite',
      content: 'demo reply',
      createdAt: 2,
      isDemo: true,
      usage: { promptTokens: 2000, completionTokens: 0, totalTokens: 2000 },
    },
  ]);

  if (summary.calls !== 1 || summary.demoCalls !== 1) {
    throw new Error(`Usage split mismatch: ${summary.calls} live / ${summary.demoCalls} demo`);
  }
  if (summary.totalTokens !== 2000 || summary.demoTokens !== 2000) {
    throw new Error(`Token split mismatch: live=${summary.totalTokens} demo=${summary.demoTokens}`);
  }
  if (summary.costUsd === null || Math.abs(summary.costUsd - 0.00175) > 1e-9) {
    throw new Error(`Live cost should exclude demo runs, got ${summary.costUsd}`);
  }
  if (summary.demoCostUsd === null || Math.abs(summary.demoCostUsd - 0.0005) > 1e-9) {
    throw new Error(`Demo cost estimate mismatch, got ${summary.demoCostUsd}`);
  }
  console.log('✅ Demo runs excluded from live spend but reported separately');
}

// 6. Test Yjs document persistence (system prompt / composer drafts survive restarts)
async function testYjsPersistenceRoundTrip() {
  console.log('\n--- 6. Testing Yjs Document Persistence ---');
  const docName = 'coprompt-room-persist-' + Date.now();

  const first = new Y.Doc();
  yjsPersistence.bindState(docName, first);
  first.getText('systemPrompt').insert(0, 'Persisted system instructions.');
  first.getText('composer').insert(0, 'Draft prompt text.');
  yjsPersistence.flushAll();

  const filePath = path.resolve(process.cwd(), 'data', 'ydocs', `${docName}.bin`);
  if (!fs.existsSync(filePath)) {
    throw new Error('Yjs persistence file was not written');
  }

  const second = new Y.Doc();
  yjsPersistence.bindState(docName, second);
  const restoredSystem = second.getText('systemPrompt').toString();
  const restoredComposer = second.getText('composer').toString();

  if (restoredSystem !== 'Persisted system instructions.' || restoredComposer !== 'Draft prompt text.') {
    throw new Error(
      `Yjs restore mismatch: system="${restoredSystem}" composer="${restoredComposer}"`
    );
  }
  console.log('✅ Yjs doc persisted to disk and restored into a fresh document');

  first.destroy();
  second.destroy();
  try {
    fs.unlinkSync(filePath);
  } catch {
    // best-effort cleanup
  }

  // A stale doc's destroy must not unregister the doc bound after it under the same
  // name; otherwise the replacement's edits would never reach disk.
  const reboundDocName = `coprompt-room-rebind-${Date.now()}`;
  const staleDoc = new Y.Doc();
  const reboundDoc = new Y.Doc();
  yjsPersistence.bindState(reboundDocName, staleDoc);
  yjsPersistence.bindState(reboundDocName, reboundDoc);
  staleDoc.destroy();
  reboundDoc.getText('systemPrompt').insert(0, 'rebound doc');
  yjsPersistence.flushAll();
  const reboundPath = path.join(DATA_YDOCS_DIR, `${reboundDocName}.bin`);
  if (!fs.existsSync(reboundPath)) {
    throw new Error('A stale destroy unregistered the doc that replaced it');
  }
  const reboundRestored = new Y.Doc();
  Y.applyUpdate(reboundRestored, new Uint8Array(fs.readFileSync(reboundPath)));
  if (reboundRestored.getText('systemPrompt').toString() !== 'rebound doc') {
    throw new Error('The replacement doc was not saved after a stale destroy');
  }
  reboundRestored.destroy();
  reboundDoc.destroy();
  try {
    fs.unlinkSync(reboundPath);
  } catch {
    // best-effort cleanup
  }
  console.log('✅ A stale document destroy leaves the replacement doc writable');

  // Yjs docs use the same collision-free naming: two distinct room IDs must not share
  // a shared-prompt document.
  const collisionBase = 'coprompt-room-collision-' + Date.now();
  const slashDocName = `${collisionBase}-a/b`;
  const spaceDocName = `${collisionBase}-a b`;
  const docsBeforeCollision = new Set(fs.readdirSync(DATA_YDOCS_DIR));
  const slashDoc = new Y.Doc();
  const spaceDoc = new Y.Doc();
  yjsPersistence.bindState(slashDocName, slashDoc);
  yjsPersistence.bindState(spaceDocName, spaceDoc);
  slashDoc.getText('systemPrompt').insert(0, 'slash doc');
  spaceDoc.getText('systemPrompt').insert(0, 'space doc');
  yjsPersistence.flushAll();

  const slashRestored = new Y.Doc();
  const spaceRestored = new Y.Doc();
  yjsPersistence.bindState(slashDocName, slashRestored);
  yjsPersistence.bindState(spaceDocName, spaceRestored);
  if (slashRestored.getText('systemPrompt').toString() !== 'slash doc') {
    throw new Error('A colliding Yjs doc name overwrote the slash doc');
  }
  if (spaceRestored.getText('systemPrompt').toString() !== 'space doc') {
    throw new Error('A colliding Yjs doc name overwrote the space doc');
  }
  const collisionDocs = fs
    .readdirSync(DATA_YDOCS_DIR)
    .filter((file) => !docsBeforeCollision.has(file));
  if (collisionDocs.length !== 2) {
    throw new Error(`Distinct Yjs doc names resolved to ${collisionDocs.length} file(s)`);
  }
  for (const file of collisionDocs) fs.unlinkSync(path.join(DATA_YDOCS_DIR, file));

  // A legacy sanitized Yjs name cannot prove which room it belongs to, so an unsafe
  // ID must not read a canonical doc that sanitizes to the same name.
  const legacyCanonicalDoc = `coprompt-room-legacy-${Date.now()}_x`;
  const legacyUnsafeDoc = legacyCanonicalDoc.replace('_x', ' x');
  const legacyCanonicalFile = path.join(DATA_YDOCS_DIR, `${legacyCanonicalDoc}.bin`);
  const canonicalDoc = new Y.Doc();
  yjsPersistence.bindState(legacyCanonicalDoc, canonicalDoc);
  canonicalDoc.getText('systemPrompt').insert(0, 'canonical only');
  yjsPersistence.flushAll();
  const unsafeDoc = new Y.Doc();
  yjsPersistence.bindState(legacyUnsafeDoc, unsafeDoc);
  if (unsafeDoc.getText('systemPrompt').toString() !== '') {
    throw new Error('An unsafe Yjs doc name read a canonical room document');
  }
  if (!yjsPersistence.getRecoveryNotice(legacyUnsafeDoc)?.includes('legacy name')) {
    throw new Error('An abandoned legacy Yjs document was not reported');
  }
  canonicalDoc.destroy();
  unsafeDoc.destroy();
  try {
    fs.unlinkSync(legacyCanonicalFile);
  } catch {
    // best-effort cleanup
  }

  // After the first join saves an empty current document, the legacy file still has not
  // been restored; a later join must keep reporting it instead of starting silently blank.
  const legacyEmptyDoc = `coprompt-room-legacy-empty-${Date.now()}_x`;
  const legacyEmptyUnsafe = legacyEmptyDoc.replace('_x', ' x');
  const emptyCurrentPath = path.join(
    DATA_YDOCS_DIR,
    docFileName(promptDocName(legacyEmptyUnsafe))
  );
  const legacyEmptyPath = path.join(
    DATA_YDOCS_DIR,
    legacyDocFileName(promptDocName(legacyEmptyUnsafe))
  );
  const legacyContent = new Y.Doc();
  legacyContent.getText('systemPrompt').insert(0, 'legacy content');
  fs.writeFileSync(legacyEmptyPath, Buffer.from(Y.encodeStateAsUpdate(legacyContent)));
  legacyContent.destroy();
  fs.writeFileSync(emptyCurrentPath, Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())));
  const emptyCurrentDoc = new Y.Doc();
  yjsPersistence.bindState(promptDocName(legacyEmptyUnsafe), emptyCurrentDoc);
  if (emptyCurrentDoc.getText('systemPrompt').toString() !== '') {
    throw new Error('An empty current doc read the legacy document');
  }
  if (!yjsPersistence.getRecoveryNotice(promptDocName(legacyEmptyUnsafe))?.includes('legacy name')) {
    throw new Error('A legacy document was not reported after an empty current doc existed');
  }
  emptyCurrentDoc.destroy();
  try {
    fs.unlinkSync(emptyCurrentPath);
  } catch {
    // best-effort cleanup
  }
  try {
    fs.unlinkSync(legacyEmptyPath);
  } catch {
    // best-effort cleanup
  }
  console.log('✅ A legacy doc is still reported after an empty current document exists');

  slashDoc.destroy();
  spaceDoc.destroy();
  slashRestored.destroy();
  spaceRestored.destroy();
  console.log('✅ Distinct room IDs keep separate Yjs documents');

  // A corrupt Yjs document is preserved, not silently replaced by the next write.
  const corruptDocName = `coprompt-room-corrupt-${Date.now()}`;
  const corruptDocPath = path.join(DATA_YDOCS_DIR, `${corruptDocName}.bin`);
  fs.writeFileSync(corruptDocPath, Buffer.from([0xff, 0xff, 0xff, 0xff]));
  const yjsNotices: string[] = [];
  yjsPersistence.setRecoveryNotifier((_, notice) => yjsNotices.push(notice));
  const corruptDoc = new Y.Doc();
  yjsPersistence.bindState(corruptDocName, corruptDoc);
  if (!yjsNotices.some((notice) => notice.includes('shared prompt'))) {
    throw new Error('Corrupt Yjs discovery did not notify the room');
  }
  const corruptDocBackups = fs
    .readdirSync(DATA_YDOCS_DIR)
    .filter((file) => file.startsWith(`${corruptDocName}.bin.corrupt-`));
  if (corruptDocBackups.length !== 1) {
    throw new Error(`Corrupt Yjs doc was not preserved exactly once: ${corruptDocBackups.length}`);
  }
  corruptDoc.getText('systemPrompt').insert(0, 'recovered prompt');
  yjsPersistence.flushAll();
  if (!fs.existsSync(corruptDocPath)) {
    throw new Error('A fresh Yjs doc was not written after its corrupt predecessor was preserved');
  }
  const corruptRestored = new Y.Doc();
  yjsPersistence.bindState(corruptDocName, corruptRestored);
  if (corruptRestored.getText('systemPrompt').toString() !== 'recovered prompt') {
    throw new Error('The recovered Yjs doc did not persist');
  }

  const yjsRoomId = corruptDocName.replace(/^coprompt-room-/, '');
  const yjsJoinNotices: string[] = [];
  const yjsJoinWs = {
    readyState: 1,
    send: (raw: string) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'DELETE_REFUSED') yjsJoinNotices.push(message.reason);
    },
  } as unknown as WebSocket;
  roomManager.joinRoom(yjsRoomId, {
    ws: yjsJoinWs,
    participant: { clientId: 'yjs_notice_reader', name: 'Prompt Reader', color: '#8b5cf6' },
    roomId: yjsRoomId,
  });
  if (!yjsJoinNotices.some((notice) => notice.includes('shared prompt'))) {
    throw new Error('Joining did not surface the Yjs recovery notice');
  }
  yjsPersistence.setRecoveryNotifier(null);
  fs.unlinkSync(path.join(DATA_YDOCS_DIR, corruptDocBackups[0]));
  if (fs.existsSync(corruptDocPath)) fs.unlinkSync(corruptDocPath);
  corruptDoc.destroy();
  corruptRestored.destroy();

  // A failed Yjs write must be visible both to the room and to the next joiner.
  const saveFailDocName = `coprompt-room-savefail-${Date.now()}`;
  const saveFailDocPath = path.join(DATA_YDOCS_DIR, `${saveFailDocName}.bin`);
  const saveFailDoc = new Y.Doc();
  yjsPersistence.bindState(saveFailDocName, saveFailDoc);
  saveFailDoc.getText('systemPrompt').insert(0, 'before failure');
  await yjsPersistence.writeState(saveFailDocName, saveFailDoc);
  const saveFailNotices: string[] = [];
  yjsPersistence.setSaveFailureNotifier((_, notice) => saveFailNotices.push(notice));
  const realRenameAgain = fs.renameSync;
  (fs as any).renameSync = () => {
    throw new Error('simulated Yjs save failure');
  };
  try {
    saveFailDoc.getText('systemPrompt').insert(16, ' after failure');
    await yjsPersistence.writeState(saveFailDocName, saveFailDoc);
  } finally {
    (fs as any).renameSync = realRenameAgain;
  }
  if (!saveFailNotices.some((notice) => notice.includes('could not be saved'))) {
    throw new Error('A failed Yjs save did not notify the room');
  }
  if (!yjsPersistence.getSaveFailureNotice(saveFailDocName)?.includes('could not be saved')) {
    throw new Error('A later joiner would not see the failed Yjs save');
  }
  await yjsPersistence.writeState(saveFailDocName, saveFailDoc);
  if (yjsPersistence.getSaveFailureNotice(saveFailDocName)) {
    throw new Error('A successful Yjs save did not clear the failure');
  }
  yjsPersistence.setSaveFailureNotifier(null);
  fs.unlinkSync(saveFailDocPath);
  saveFailDoc.destroy();

  // A throwing notice callback must not abort binding or the update listener.
  const throwingDocName = `coprompt-room-throwing-${Date.now()}`;
  const throwingDocPath = path.join(DATA_YDOCS_DIR, `${throwingDocName}.bin`);
  fs.writeFileSync(throwingDocPath, Buffer.from([0xff, 0xff, 0xff, 0xff]));
  yjsPersistence.setRecoveryNotifier(() => {
    throw new Error('simulated notifier failure');
  });
  const throwingDoc = new Y.Doc();
  try {
    yjsPersistence.bindState(throwingDocName, throwingDoc);
  } catch {
    throw new Error('A throwing recovery notifier aborted Yjs binding');
  }
  if (!yjsPersistence.getRecoveryNotice(throwingDocName)?.includes('could not be read')) {
    throw new Error('A throwing notifier lost the Yjs recovery state');
  }
  yjsPersistence.setRecoveryNotifier(null);
  const throwingBackups = fs
    .readdirSync(DATA_YDOCS_DIR)
    .filter((file) => file.startsWith(`${throwingDocName}.bin.corrupt-`));
  for (const file of throwingBackups) fs.unlinkSync(path.join(DATA_YDOCS_DIR, file));
  if (fs.existsSync(throwingDocPath)) fs.unlinkSync(throwingDocPath);
  throwingDoc.destroy();
  console.log('✅ A corrupt Yjs document is preserved before a fresh one is written');
  console.log('✅ A failed Yjs save is reported and clears after a successful write');
}

// 7. Test interrupted-stream recovery, in-place retry, and room-file safety
async function testInterruptedStreamRecovery() {
  console.log('\n--- 7. Testing Interrupted Stream Recovery & Retry ---');

  // A failed atomic save must leave the previous room bytes untouched and no temp file.
  const atomicRoomId = 'test-atomic-' + Date.now();
  const atomicPath = path.join(DATA_ROOMS_DIR, `${atomicRoomId}.json`);
  const oldMessage: MessageNode = {
    id: 'msg_atomic_old',
    parentId: null,
    role: 'user',
    authorName: 'Tester',
    content: 'Keep this room intact',
    createdAt: Date.now(),
  };
  persistence.saveRoom(atomicRoomId, { ...DEFAULT_CONFIG }, [oldMessage], []);
  const beforeFailedSave = fs.readFileSync(atomicPath, 'utf-8');
  const realRenameSync = fs.renameSync;
  (fs as any).renameSync = () => {
    throw new Error('simulated rename failure');
  };
  try {
    persistence.saveRoom(
      atomicRoomId,
      { ...DEFAULT_CONFIG },
      [{ ...oldMessage, id: 'msg_atomic_new', content: 'Must not replace' }],
      []
    );
  } finally {
    (fs as any).renameSync = realRenameSync;
  }
  const afterFailedSave = fs.readFileSync(atomicPath, 'utf-8');
  if (afterFailedSave !== beforeFailedSave) {
    throw new Error('A failed room save replaced the previous room file');
  }
  if (fs.existsSync(`${atomicPath}.tmp`)) {
    throw new Error('A failed room save left its temp file behind');
  }

  // A failed write phase must behave the same way.
  const realWriteFileSync = fs.writeFileSync;
  (fs as any).writeFileSync = () => {
    throw new Error('simulated write failure');
  };
  try {
    persistence.saveRoom(
      atomicRoomId,
      { ...DEFAULT_CONFIG },
      [{ ...oldMessage, id: 'msg_atomic_write_fail', content: 'Must not replace' }],
      []
    );
  } finally {
    (fs as any).writeFileSync = realWriteFileSync;
  }
  if (fs.readFileSync(atomicPath, 'utf-8') !== beforeFailedSave) {
    throw new Error('A failed write replaced the previous room file');
  }
  if (fs.existsSync(`${atomicPath}.tmp`)) {
    throw new Error('A failed write left its temp file behind');
  }

  // A sync failure must also leave the old bytes and no temp file.
  const realFsyncSync = fs.fsyncSync;
  (fs as any).fsyncSync = () => {
    throw new Error('simulated fsync failure');
  };
  try {
    persistence.saveRoom(
      atomicRoomId,
      { ...DEFAULT_CONFIG },
      [{ ...oldMessage, id: 'msg_atomic_fsync_fail', content: 'Must not replace' }],
      []
    );
  } finally {
    (fs as any).fsyncSync = realFsyncSync;
  }
  if (fs.readFileSync(atomicPath, 'utf-8') !== beforeFailedSave) {
    throw new Error('A failed fsync replaced the previous room file');
  }
  if (fs.existsSync(`${atomicPath}.tmp`)) {
    throw new Error('A failed fsync left its temp file behind');
  }
  fs.unlinkSync(atomicPath);

  // An unreadable room is preserved beside the data, not silently discarded.
  const corruptRoomId = 'test-corrupt-' + Date.now();
  const corruptPath = path.join(DATA_ROOMS_DIR, `${corruptRoomId}.json`);
  fs.writeFileSync(corruptPath, '{"messages": [', 'utf-8');
  const fresh = persistence.loadRoom(corruptRoomId);
  if (fresh.messages.length !== 0) {
    throw new Error('A corrupt room did not load fresh');
  }
  const corruptBackups = fs
    .readdirSync(DATA_ROOMS_DIR)
    .filter((file) => file.startsWith(`${corruptRoomId}.json.corrupt-`));
  if (corruptBackups.length !== 1) {
    throw new Error(`Corrupt room was not preserved exactly once: ${corruptBackups.length}`);
  }
  fs.unlinkSync(path.join(DATA_ROOMS_DIR, corruptBackups[0]));
  if (fs.existsSync(corruptPath)) fs.unlinkSync(corruptPath);

  // If the unreadable file cannot be moved aside, the room must not become a writable
  // empty room that overwrites the only copy.
  const blockedRoomId = 'test-blocked-corrupt-' + Date.now();
  const blockedPath = path.join(DATA_ROOMS_DIR, `${blockedRoomId}.json`);
  fs.writeFileSync(blockedPath, '{"still": "the only copy"', 'utf-8');
  (fs as any).renameSync = () => {
    throw new Error('simulated backup failure');
  };
  try {
    persistence.loadRoom(blockedRoomId);
    persistence.saveRoom(
      blockedRoomId,
      { ...DEFAULT_CONFIG },
      [{ ...oldMessage, id: 'msg_blocked', content: 'Must not overwrite' }],
      []
    );
  } finally {
    (fs as any).renameSync = realRenameSync;
  }
  if (fs.readFileSync(blockedPath, 'utf-8') !== '{"still": "the only copy"') {
    throw new Error('An unpreservable room was overwritten by a fresh save');
  }
  fs.unlinkSync(blockedPath);

  // Recovery and paused saving must reach the room UI, not only the server log.
  const noticeRoomId = 'test-save-notice-' + Date.now();
  const noticePath = path.join(DATA_ROOMS_DIR, `${noticeRoomId}.json`);
  const noticeFilesBefore = new Set(fs.readdirSync(DATA_ROOMS_DIR));
  fs.writeFileSync(noticePath, '{"broken":', 'utf-8');
  (fs as any).renameSync = () => {
    throw new Error('simulated backup failure');
  };
  try {
    persistence.loadRoom(noticeRoomId);
  } finally {
    (fs as any).renameSync = realRenameSync;
  }
  if (!persistence.getRecoveryNotice(noticeRoomId)?.includes('Saving is paused')) {
    throw new Error('A paused room did not record a recovery notice');
  }

  const sentNotices: string[] = [];
  const noticeWs = {
    readyState: 1,
    send: (raw: string) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'DELETE_REFUSED') sentNotices.push(message.reason);
    },
  } as unknown as WebSocket;
  roomManager.joinRoom(noticeRoomId, {
    ws: noticeWs,
    participant: { clientId: 'notice_reader', name: 'Reader', color: '#14b8a6' },
    roomId: noticeRoomId,
  });
  roomManager.addMessage(noticeRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Reader',
    content: 'persist this',
  });
  if (!sentNotices.some((notice) => notice.includes('backup was preserved'))) {
    throw new Error('Joining a recovered room did not show its recovery notice');
  }
  if (!sentNotices.some((notice) => notice.includes('cannot be saved'))) {
    throw new Error('A failed save did not notify the room');
  }

  // A socket that throws on send must not take down the room or persistence.
  const throwingWs = {
    readyState: 1,
    send: () => {
      throw new Error('simulated closed socket');
    },
  } as unknown as WebSocket;
  try {
    roomManager.sendToClient(throwingWs, { type: 'DELETE_REFUSED', reason: 'test' });
  } catch {
    throw new Error('A throwing socket escaped the send guard');
  }

  // A client joining after the failure (and after any banner was dismissed) must see
  // that saving is still paused, not a normal room.
  const laterNotices: string[] = [];
  const laterWs = {
    readyState: 1,
    send: (raw: string) => {
      const message = JSON.parse(raw.toString());
      if (message.type === 'DELETE_REFUSED') laterNotices.push(message.reason);
    },
  } as unknown as WebSocket;
  roomManager.joinRoom(noticeRoomId, {
    ws: laterWs,
    participant: { clientId: 'notice_latecomer', name: 'Latecomer', color: '#f59e0b' },
    roomId: noticeRoomId,
  });
  if (!laterNotices.some((notice) => notice.includes('cannot be saved'))) {
    throw new Error('A later joiner was not told that saving is paused');
  }
  const laterCombined = laterNotices.find((notice) => notice.includes('backup was preserved'));
  if (!laterCombined?.includes('cannot be saved')) {
    throw new Error('Join warnings overwrote each other instead of being combined');
  }
  for (const file of fs.readdirSync(DATA_ROOMS_DIR)) {
    if (!noticeFilesBefore.has(file)) fs.unlinkSync(path.join(DATA_ROOMS_DIR, file));
  }

  // Distinct room IDs must never share a file, even when they sanitize the same way.
  const collisionBase = 'test-id-collision-' + Date.now();
  const slashRoomId = `${collisionBase}-a/b`;
  const spaceRoomId = `${collisionBase}-a b`;
  const roomsBeforeCollision = new Set(fs.readdirSync(DATA_ROOMS_DIR));
  persistence.saveRoom(
    slashRoomId,
    { ...DEFAULT_CONFIG },
    [{ ...oldMessage, id: 'msg_slash_room', content: 'slash room' }],
    []
  );
  persistence.saveRoom(
    spaceRoomId,
    { ...DEFAULT_CONFIG },
    [{ ...oldMessage, id: 'msg_space_room', content: 'space room' }],
    []
  );
  const slashLoaded = persistence.loadRoom(slashRoomId);
  const spaceLoaded = persistence.loadRoom(spaceRoomId);
  if (slashLoaded.messages[0]?.content !== 'slash room') {
    throw new Error('A colliding room ID overwrote the slash room');
  }
  if (spaceLoaded.messages[0]?.content !== 'space room') {
    throw new Error('A colliding room ID overwrote the space room');
  }
  const collisionFiles = fs
    .readdirSync(DATA_ROOMS_DIR)
    .filter((file) => !roomsBeforeCollision.has(file));
  if (collisionFiles.length !== 2) {
    throw new Error(`Distinct room IDs resolved to ${collisionFiles.length} file(s)`);
  }
  for (const file of collisionFiles) fs.unlinkSync(path.join(DATA_ROOMS_DIR, file));

  // A legacy sanitized file may only be read when its stored id proves ownership.
  const legacyBefore = new Set(fs.readdirSync(DATA_ROOMS_DIR));
  const legacyCanonicalId = `test-legacy-${Date.now()}_x`;
  const legacyCanonicalPath = path.join(DATA_ROOMS_DIR, `${legacyCanonicalId}.json`);
  persistence.saveRoom(
    legacyCanonicalId,
    { ...DEFAULT_CONFIG },
    [{ ...oldMessage, id: 'msg_legacy_canonical', content: 'canonical room' }],
    []
  );
  const unsafeLookalike = legacyCanonicalId.replace('_x', ' x');
  const unsafeRead = persistence.loadRoom(unsafeLookalike);
  if (unsafeRead.messages.length !== 0) {
    throw new Error('An unsafe room read a canonical room through a legacy path');
  }
  if (persistence.loadRoom(legacyCanonicalId).messages[0]?.content !== 'canonical room') {
    throw new Error('The canonical room was disturbed by an unsafe legacy lookup');
  }
  const canonicalBackups = fs
    .readdirSync(DATA_ROOMS_DIR)
    .filter((file) => file.startsWith(`${legacyCanonicalId}.json.corrupt-`));
  if (canonicalBackups.length > 0) {
    throw new Error('An unsafe lookup backed up a canonical room file');
  }

  // A genuine legacy unsafe room stores its own id and still migrates on save.
  const genuineId = `test-legacy-genuine-${Date.now()} a/b`;
  const genuineLegacyPath = path.join(
    DATA_ROOMS_DIR,
    `${genuineId.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`
  );
  fs.writeFileSync(
    genuineLegacyPath,
    JSON.stringify({
      id: genuineId,
      config: DEFAULT_CONFIG,
      messages: [{ ...oldMessage, id: 'msg_genuine_legacy', content: 'genuine legacy' }],
      marginComments: [],
    }),
    'utf-8'
  );
  if (persistence.loadRoom(genuineId).messages[0]?.content !== 'genuine legacy') {
    throw new Error('A genuine legacy room was not read');
  }
  persistence.saveRoom(
    genuineId,
    { ...DEFAULT_CONFIG },
    [{ ...oldMessage, id: 'msg_genuine_migrated', content: 'migrated legacy' }],
    []
  );
  if (persistence.loadRoom(genuineId).messages[0]?.content !== 'migrated legacy') {
    throw new Error('A genuine legacy room did not migrate to its hashed path');
  }
  fs.unlinkSync(legacyCanonicalPath);
  fs.unlinkSync(genuineLegacyPath);
  for (const file of fs.readdirSync(DATA_ROOMS_DIR)) {
    if (!legacyBefore.has(file)) fs.unlinkSync(path.join(DATA_ROOMS_DIR, file));
  }
  console.log('✅ Failed saves keep the old room, and unreadable rooms are preserved');

  // A file whose stored id names another room must be moved aside, never overwritten.
  const foreignId = 'test-foreign-' + Date.now();
  const foreignPath = path.join(DATA_ROOMS_DIR, `${foreignId}.json`);
  fs.writeFileSync(
    foreignPath,
    JSON.stringify({
      id: foreignId.toUpperCase(),
      config: DEFAULT_CONFIG,
      messages: [{ ...oldMessage, id: 'msg_foreign', content: 'belongs elsewhere' }],
      marginComments: [],
    }),
    'utf-8'
  );
  const foreignRead = persistence.loadRoom(foreignId);
  if (foreignRead.messages.length !== 0) {
    throw new Error('A room exposed a file whose stored id belongs elsewhere');
  }
  const foreignBackups = fs
    .readdirSync(DATA_ROOMS_DIR)
    .filter((file) => file.startsWith(`${foreignId}.json.foreign-`));
  if (foreignBackups.length !== 1) {
    throw new Error(`Foreign room file was not preserved exactly once: ${foreignBackups.length}`);
  }
  persistence.saveRoom(
    foreignId,
    { ...DEFAULT_CONFIG },
    [{ ...oldMessage, id: 'msg_foreign_fresh', content: 'fresh after foreign' }],
    []
  );
  if (persistence.loadRoom(foreignId).messages[0]?.content !== 'fresh after foreign') {
    throw new Error('A foreign room file blocked the fresh room from saving');
  }
  fs.unlinkSync(path.join(DATA_ROOMS_DIR, foreignBackups[0]));
  if (fs.existsSync(foreignPath)) fs.unlinkSync(foreignPath);

  console.log('✅ Distinct room IDs resolve to distinct room files');
  console.log('✅ Legacy room files are read only when their stored id matches');
  console.log('✅ A file for another room is preserved before this room writes');

  // A room persisted mid-stream must not restore a message stuck in streaming state
  const interruptedRoomId = 'test-interrupt-' + Date.now();
  persistence.saveRoom(
    interruptedRoomId,
    { ...DEFAULT_CONFIG, activeLeafId: 'msg_interrupted' },
    [
      {
        id: 'msg_interrupted',
        parentId: null,
        role: 'assistant',
        authorName: 'google/gemini-3.1-flash-lite',
        modelId: 'google/gemini-3.1-flash-lite',
        content: '',
        isStreaming: true,
        createdAt: Date.now(),
      },
    ],
    []
  );

  const restoredRoom = roomManager.getOrCreateRoom(interruptedRoomId);
  const restored = restoredRoom.messages[0];
  if (!restored) throw new Error('Interrupted room lost its message on reload');
  if (restored.isStreaming) throw new Error('Streaming flag survived a room reload');
  if (!restored.content.includes('interrupted')) {
    throw new Error(`Interrupted message was not settled: "${restored.content}"`);
  }
  console.log('✅ Streaming message normalized on reload and marked interrupted');

  // Retry regenerates the same message in place instead of adding a sibling
  const retryRoomId = 'test-retry-' + Date.now();
  const userMsg = roomManager.addMessage(retryRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Tester',
    content: 'Retry me',
  });
  const failed = roomManager.addMessage(retryRoomId, {
    parentId: userMsg.id,
    role: 'assistant',
    authorName: 'google/gemini-3.1-flash-lite',
    modelId: 'google/gemini-3.1-flash-lite',
    content: '⚠️ Error: Google AI Studio: high demand',
  });

  const before = roomManager.getOrCreateRoom(retryRoomId).messages.length;

  await streamSingleModelResponse({
    roomId: retryRoomId,
    authorName: 'Tester',
    promptText: 'Retry me',
    modelId: 'google/gemini-3.1-flash-lite',
    temperature: 0.7,
    parentId: userMsg.id,
    reuseMessageId: failed.id,
    demo: true,
  });

  const afterRoom = roomManager.getOrCreateRoom(retryRoomId);
  const retried = afterRoom.messages.find((m) => m.id === failed.id);

  if (afterRoom.messages.length !== before) {
    throw new Error(`Retry added a new message: ${before} -> ${afterRoom.messages.length}`);
  }
  if (!retried || retried.content.trim().length === 0 || retried.isStreaming) {
    throw new Error('Retry did not fill the existing message');
  }
  if (!retried.usage || retried.usage.totalTokens <= 0) {
    throw new Error('Retry did not record token usage');
  }
  console.log('✅ Retry regenerates the failed message in place with fresh content and usage');
}

// 8. Test model dropdown truthfulness and clearing history mid-generation
async function testModelSelectAndClearDuringGeneration() {
  console.log('\n--- 8. Testing Model Select Options & Clear During Generation ---');

  const presetOptions = getModelSelectOptions('google/gemini-3.1-flash-lite');
  if (presetOptions.length !== PRESET_MODELS.length) {
    throw new Error('Preset model should not add a synthetic option');
  }

  const customOptions = getModelSelectOptions('custom/vendor-model-x');
  if (customOptions[0]?.id !== 'custom/vendor-model-x') {
    throw new Error('Custom model ID missing from the dropdown options');
  }
  if (customOptions.length !== PRESET_MODELS.length + 1) {
    throw new Error('Custom option should be prepended exactly once');
  }
  if (!String(customOptions[0].name).includes('custom/vendor-model-x')) {
    throw new Error('Custom option label does not name the configured model');
  }
  console.log('✅ Model dropdown reports custom IDs instead of a misleading preset');

  // Clearing history while streaming must abort the stream and release the lock
  const roomId = 'test-clear-' + Date.now();
  const abortController = new AbortController();
  roomManager.setGenerationStatus(roomId, true, 'Tester', 'demo', abortController);

  const streamPromise = streamSingleModelResponse({
    roomId,
    authorName: 'Tester',
    promptText: 'Stream something long enough to clear mid-flight.',
    modelId: 'google/gemini-3.1-flash-lite',
    temperature: 0.7,
    demo: true,
    abortSignal: abortController.signal,
  });

  await new Promise((resolve) => setTimeout(resolve, 120));
  roomManager.stopGeneration(roomId);
  roomManager.clearHistory(roomId);

  const partial = await streamPromise;
  const room = roomManager.getOrCreateRoom(roomId);

  if (partial.length === 0) {
    throw new Error('Expected the aborted demo stream to have produced partial content');
  }
  if (room.messages.length !== 0) {
    throw new Error(`Clear during generation left ${room.messages.length} message(s)`);
  }
  if (room.isGenerating) {
    throw new Error('Generation lock survived clearing history');
  }
  console.log('✅ Clear during generation aborts the stream and releases the room lock');
}

// 9. Test one-time system prompt seeding and markdown export content
async function testSeedAndMarkdownExport() {
  console.log('\n--- 9. Testing System Prompt Seeding & Markdown Export ---');

  const doc = new Y.Doc();
  const seededFirst = seedSystemPrompt(doc, 'Default system instructions.');
  const seededSecond = seedSystemPrompt(doc, 'Default system instructions.');
  const fragment = doc.getXmlFragment('systemPrompt');

  if (!seededFirst) throw new Error('First call should seed the system prompt');
  if (seededSecond) throw new Error('Second call must not seed again');
  if (fragment.length !== 1) {
    throw new Error(`Expected one seeded paragraph, got ${fragment.length}`);
  }

  const paragraph = fragment.get(0) as Y.XmlElement;
  const seededText = paragraph.get(0)?.toString() || '';
  if (!seededText.includes('Default system instructions.')) {
    throw new Error(`Seeded paragraph content mismatch: "${seededText}"`);
  }

  // A user-cleared doc must not be re-seeded on a later mount
  paragraph.delete(0, paragraph.length);
  if (seedSystemPrompt(doc, 'Default system instructions.')) {
    throw new Error('Cleared room was re-seeded with the default prompt');
  }
  console.log('✅ System prompt seeded once per room and never restored after clearing');

  const messages: MessageNode[] = [
    { id: 'u1', parentId: null, role: 'user', authorName: 'Alice', content: 'Hello', createdAt: 1 },
    {
      id: 'a1',
      parentId: 'u1',
      role: 'assistant',
      authorName: 'google/gemini-3.1-flash-lite',
      modelId: 'google/gemini-3.1-flash-lite',
      content: 'Answer text',
      createdAt: 2,
      usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
    },
    {
      id: 'w1',
      parentId: 'u1',
      role: 'whisper',
      authorName: 'Bob',
      authorColor: '#10b981',
      content: 'secret whisper about the answer',
      createdAt: 3,
    },
  ];

  const markdown = exportRoomToMarkdown(
    'export-room',
    { ...DEFAULT_CONFIG, activeLeafId: 'a1' },
    messages,
    [
      {
        id: 'c1',
        messageId: 'a1',
        authorName: 'Alice',
        authorColor: '#3b82f6',
        text: 'margin note',
        resolved: false,
        createdAt: 4,
      },
    ],
    'You are terse.'
  );

  for (const expected of ['secret whisper about the answer', 'margin note', '## Usage', 'You are terse.']) {
    if (!markdown.includes(expected)) {
      throw new Error(`Markdown export missing: ${expected}`);
    }
  }
  if (!/Live: 1 call/.test(markdown)) {
    throw new Error('Markdown export missing live usage summary');
  }
  console.log('✅ Markdown export keeps whispers, comments, system prompt and usage');
}

// 10. Test provider detection and key-aware model compatibility
async function testProviderAwareModelGating() {
  console.log('\n--- 10. Testing Provider-Aware Model Gating ---');

  const cases: Array<[string, 'google' | 'openrouter']> = [
    ['AIzaSyExampleKey', 'google'],
    ['AQ.Ab8RN6Example', 'google'],
    ['  AIzaPaddedKey  ', 'google'],
    ['sk-or-v1-example', 'openrouter'],
    ['', 'openrouter'],
  ];
  for (const [key, expected] of cases) {
    const actual = detectProviderFromKey(key);
    if (actual !== expected) {
      throw new Error(`detectProviderFromKey(${JSON.stringify(key)}) = ${actual}, want ${expected}`);
    }
  }

  if (resolveKeyProvider('', 'auto') !== null) {
    throw new Error('No key should resolve to no provider');
  }
  if (resolveKeyProvider('sk-or-v1-x', 'google') !== 'google') {
    throw new Error('Explicit provider choice must override the key prefix');
  }
  if (resolveKeyProvider('AIzaKey', 'openrouter') !== 'openrouter') {
    throw new Error('Explicit OpenRouter choice must override a Google-looking key');
  }
  if (resolveKeyProvider('sk-or-v1-x', 'auto') !== 'openrouter') {
    throw new Error('Auto-detect should read the key prefix');
  }

  const compatibleWithGoogle = ['google/gemini-3.1-flash-lite', 'gemini-2.5-pro', 'GOOGLE/Gemini-3.1-Pro-Preview'];
  for (const model of compatibleWithGoogle) {
    if (!isModelCompatibleWithProvider(model, 'google')) {
      throw new Error(`${model} should be usable with a Google key`);
    }
  }

  const incompatibleWithGoogle = ['anthropic/claude-3.5-sonnet', 'openai/gpt-4o', 'meta-llama/llama-3.3-70b-instruct'];
  for (const model of incompatibleWithGoogle) {
    if (isModelCompatibleWithProvider(model, 'google')) {
      throw new Error(`${model} must be flagged as unusable with a Google key`);
    }
  }

  if (!isModelCompatibleWithProvider('anthropic/claude-3.5-sonnet', 'openrouter')) {
    throw new Error('OpenRouter keys must accept third-party models');
  }
  if (!isModelCompatibleWithProvider('', 'google')) {
    throw new Error('An empty model ID should not be flagged as incompatible');
  }

  const blockedPresets = PRESET_MODELS.filter(
    (m) => !isModelCompatibleWithProvider(m.id, 'google')
  ).length;
  if (blockedPresets === 0) {
    throw new Error('Expected some presets to be OpenRouter-only under a Google key');
  }
  console.log(
    `✅ Provider gating flags ${blockedPresets}/${PRESET_MODELS.length} presets as OpenRouter-only under a Google key`
  );

  // Run guard message
  if (incompatibleModelReason('google/gemini-3.1-flash-lite', 'openai/gpt-4o', false, 'google') !== null) {
    throw new Error('A compatible Model A should not block Run');
  }
  if (incompatibleModelReason('anthropic/claude-3.5-sonnet', 'openai/gpt-4o', false, null) !== null) {
    throw new Error('No key (demo mode) must never block Run');
  }

  const reasonA = incompatibleModelReason('anthropic/claude-3.5-sonnet', 'google/gemini-3.1-flash-lite', false, 'google');
  if (!reasonA || !reasonA.includes('Model A') || !reasonA.includes('anthropic/claude-3.5-sonnet')) {
    throw new Error(`Model A block reason was wrong: ${reasonA}`);
  }

  if (incompatibleModelReason('google/gemini-3.1-flash-lite', 'openai/gpt-4o', false, 'google') !== null) {
    throw new Error('Model B must not block Run while compare mode is off');
  }
  const reasonB = incompatibleModelReason('google/gemini-3.1-flash-lite', 'openai/gpt-4o', true, 'google');
  if (!reasonB || !reasonB.includes('Model B')) {
    throw new Error(`Model B block reason was wrong: ${reasonB}`);
  }
  if (incompatibleModelReason('anthropic/claude-3.5-sonnet', 'openai/gpt-4o', true, 'openrouter') !== null) {
    throw new Error('OpenRouter keys must never block Run');
  }
  console.log('✅ Run guard blocks only the incompatible model, and never in demo or OpenRouter mode');

  // Retry gates on the message's own model, not the room's current selection
  if (isModelBlockedForProvider('anthropic/claude-3.5-sonnet', 'google') !== true) {
    throw new Error('Retry must be blocked for a third-party message under a Google key');
  }
  if (isModelBlockedForProvider('google/gemini-3.1-flash-lite', 'google') !== false) {
    throw new Error('Retry must stay available for a Gemini message under a Google key');
  }
  if (isModelBlockedForProvider('anthropic/claude-3.5-sonnet', 'openrouter') !== false) {
    throw new Error('Retry must stay available under an OpenRouter key');
  }
  if (isModelBlockedForProvider(undefined, 'google') !== false) {
    throw new Error('Retry must not be blocked when a message has no model id');
  }
  console.log('✅ Retry is gated on the message model and stays usable for Gemini or demo messages');
}

// 11. Test turn deletion: prune downward, repair the head, keep sibling branches intact
async function testTurnDeletion() {
  console.log('\n--- 11. Testing Turn Deletion ---');
  const roomId = 'test-delete-' + Date.now();

  const u1 = roomManager.addMessage(roomId, { parentId: null, role: 'user', authorName: 'Alice', content: 'First prompt' });
  const a1 = roomManager.addMessage(roomId, { parentId: u1.id, role: 'assistant', authorName: 'Model A', modelId: 'google/gemini-2.5-flash', content: 'First answer' });
  const w1 = roomManager.addMessage(roomId, { parentId: a1.id, role: 'whisper', authorName: 'Bob', content: 'note on the first answer' });

  // Branch A: a compare pair, a follow-up turn under it, and a whisper on that turn.
  const u2 = roomManager.addMessage(roomId, { parentId: a1.id, role: 'user', authorName: 'Alice', content: 'Second prompt' });
  const a2 = roomManager.addMessage(roomId, { parentId: u2.id, role: 'assistant', authorName: 'Model A', modelId: 'google/gemini-2.5-flash', content: 'Second answer', compareGroupId: 'cmp_delete' });
  const a2b = roomManager.addMessage(roomId, { parentId: u2.id, role: 'assistant', authorName: 'Model B', modelId: 'anthropic/claude-3.5-sonnet', content: 'Rival answer', compareGroupId: 'cmp_delete' });
  const u3 = roomManager.addMessage(roomId, { parentId: a2.id, role: 'user', authorName: 'Alice', content: 'Follow-up' });
  const a3 = roomManager.addMessage(roomId, { parentId: u3.id, role: 'assistant', authorName: 'Model A', modelId: 'google/gemini-2.5-flash', content: 'Third answer' });
  roomManager.addMessage(roomId, { parentId: u3.id, role: 'whisper', authorName: 'Bob', content: 'note on the follow-up' });

  // Branch B hangs off the same fork and must survive untouched.
  const u2x = roomManager.addMessage(roomId, { parentId: a1.id, role: 'user', authorName: 'Alice', content: 'Alternative prompt' });
  const a2x = roomManager.addMessage(roomId, { parentId: u2x.id, role: 'assistant', authorName: 'Model A', modelId: 'google/gemini-2.5-flash', content: 'Alternative answer' });

  roomManager.addMarginComment(roomId, {
    messageId: a2.id,
    authorName: 'Bob',
    authorColor: '#f59e0b',
    text: 'thread on branch A',
    parentCommentId: null,
  });
  roomManager.setActiveLeaf(roomId, a2b.id);
  roomManager.setActiveLeaf(roomId, a3.id);

  const result = roomManager.deleteMessage(roomId, u2.id);
  if (!result) throw new Error('Deleting a turn returned nothing');

  const room = roomManager.getOrCreateRoom(roomId);
  const remaining = room.messages.map((m) => m.id).sort();
  const expected = [u1.id, a1.id, w1.id, u2x.id, a2x.id].sort();

  if (result.removed.length !== 6) {
    throw new Error(`Expected 6 messages removed, got ${result.removed.length}`);
  }
  if (JSON.stringify(remaining) !== JSON.stringify(expected)) {
    throw new Error(`Wrong survivors after turn delete: ${JSON.stringify(remaining)}`);
  }
  if (room.config.activeLeafId !== a2x.id) {
    throw new Error(
      `Head should fall back to the newest surviving branch tip, got ${room.config.activeLeafId}`
    );
  }
  if (!getAllBranchLeaves(room.messages).some((leaf) => leaf.id === room.config.activeLeafId)) {
    throw new Error('Head is no longer a branch tip after deletion');
  }
  if (room.marginComments.length !== 0) {
    throw new Error(`Margin comments on deleted messages survived: ${room.marginComments.length}`);
  }
  if (room.config.comparePicks?.cmp_delete) {
    throw new Error('A compare pick survived the deletion of its whole group');
  }
  console.log('✅ Turn delete prunes the branch below it, moves the head to a surviving tip');

  // Deleting one side of an undecided compare pair leaves a normal reply, not a lone card.
  const loneRoomId = 'test-delete-compare-' + Date.now();
  const q = roomManager.addMessage(loneRoomId, { parentId: null, role: 'user', authorName: 'Alice', content: 'Pick one' });
  const keep = roomManager.addMessage(loneRoomId, { parentId: q.id, role: 'assistant', authorName: 'Model A', modelId: 'google/gemini-2.5-flash', content: 'Kept', compareGroupId: 'cmp_lone' });
  const drop = roomManager.addMessage(loneRoomId, { parentId: q.id, role: 'assistant', authorName: 'Model B', modelId: 'anthropic/claude-3.5-sonnet', content: 'Dropped', compareGroupId: 'cmp_lone' });

  roomManager.deleteMessage(loneRoomId, drop.id);
  const loneRoom = roomManager.getOrCreateRoom(loneRoomId);
  if (loneRoom.messages.length !== 2) {
    throw new Error(`Deleting one compare response left ${loneRoom.messages.length} messages`);
  }
  if (loneRoom.messages.find((m) => m.id === keep.id)?.compareGroupId !== undefined) {
    throw new Error('Surviving compare response kept a dangling compare group');
  }
  console.log('✅ Deleting half a compare pair leaves the survivor as a normal reply');

  // Deleting the compare response that holds the head must repair the head as well.
  const headRoomId = 'test-delete-compare-head-' + Date.now();
  const hq = roomManager.addMessage(headRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Head compare prompt',
  });
  const hFirst = roomManager.addMessage(headRoomId, {
    parentId: hq.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Head response',
    compareGroupId: 'cmp_head',
  });
  const hSecond = roomManager.addMessage(headRoomId, {
    parentId: hq.id,
    role: 'assistant',
    authorName: 'Model B',
    modelId: 'anthropic/claude-3.5-sonnet',
    content: 'Other response',
    compareGroupId: 'cmp_head',
  });
  if (roomManager.getOrCreateRoom(headRoomId).config.activeLeafId !== hFirst.id) {
    throw new Error('Compare head should sit on the first response before the delete');
  }

  roomManager.deleteMessage(headRoomId, hFirst.id);
  const headRoom = roomManager.getOrCreateRoom(headRoomId);
  if (headRoom.config.activeLeafId !== hSecond.id) {
    throw new Error(
      `Deleting the head compare response left the head at ${headRoom.config.activeLeafId}`
    );
  }
  if (headRoom.messages.find((m) => m.id === hSecond.id)?.compareGroupId !== undefined) {
    throw new Error('Surviving compare response kept a dangling compare group after a head delete');
  }
  if (
    !getAllBranchLeaves(headRoom.messages).some(
      (leaf) => leaf.id === headRoom.config.activeLeafId
    )
  ) {
    throw new Error('Head is not a tip after deleting the head compare response');
  }
  console.log('✅ Deleting the head compare response moves the head to the surviving tip');

  // "Only" remove: one mid-branch message goes, its children take its place.
  const onlyRoomId = 'test-delete-only-' + Date.now();
  const op = roomManager.addMessage(onlyRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Opening prompt',
  });
  const oa = roomManager.addMessage(onlyRoomId, {
    parentId: op.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Bad answer to drop on its own',
  });
  const of = roomManager.addMessage(onlyRoomId, {
    parentId: oa.id,
    role: 'user',
    authorName: 'Bob',
    content: 'Follow-up worth keeping',
  });
  const ot = roomManager.addMessage(onlyRoomId, {
    parentId: of.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Kept answer',
  });

  roomManager.deleteMessage(onlyRoomId, oa.id, 'node');
  const onlyRoom = roomManager.getOrCreateRoom(onlyRoomId);
  if (onlyRoom.messages.length !== 3) {
    throw new Error(`Only-remove left ${onlyRoom.messages.length} messages, expected 3`);
  }
  if (onlyRoom.messages.find((m) => m.id === of.id)?.parentId !== op.id) {
    throw new Error('Only-remove did not re-attach the child to the deleted message\'s parent');
  }
  if (onlyRoom.config.activeLeafId !== ot.id) {
    throw new Error('Only-remove moved the head even though it was not the deleted message');
  }
  const splicedContext = assembleLlmContext(onlyRoom.messages, onlyRoom.config.activeLeafId);
  const splicedContents = splicedContext.map((m) => m.content);
  if (splicedContents.some((content) => content.includes('Bad answer'))) {
    throw new Error(`Removed reply still reaches the LLM context: ${JSON.stringify(splicedContents)}`);
  }
  if (splicedContext[0].role !== 'user' || splicedContext[1].role !== 'user') {
    throw new Error(
      `Spliced follow-up should now follow the opening prompt directly, got ${JSON.stringify(splicedContext.map((m) => m.role))}`
    );
  }
  const spliceSizes = getSubtreeSizes(onlyRoom.messages);
  if (spliceSizes[op.id] !== 3 || spliceSizes[of.id] !== 2 || spliceSizes[ot.id] !== 1) {
    throw new Error(`Subtree sizes are wrong after the splice: ${JSON.stringify(spliceSizes)}`);
  }

  // Both message surfaces use one copy builder; keep its counts and grammar honest.
  const rootTurnCopy = buildDeleteCopy({ kind: 'turn', subtreeSize: 3, parentId: null });
  if (!rootTurnCopy.deleteConfirm.includes('the 2 messages after it')) {
    throw new Error(`Turn delete copy lost its count: ${rootTurnCopy.deleteConfirm}`);
  }
  if (!rootTurnCopy.removeOnlyConfirm.includes('become the start of this conversation')) {
    throw new Error(`Root Only copy should not promise a parent: ${rootTurnCopy.removeOnlyConfirm}`);
  }
  const responseCopy = buildDeleteCopy({
    kind: 'response',
    subtreeSize: 2,
    parentId: 'prompt_1',
    note: "The other model's response stays.",
    parentNoun: 'prompt',
  });
  if (!responseCopy.deleteConfirm.includes("other model's response stays")) {
    throw new Error(`Compare delete copy lost its sibling note: ${responseCopy.deleteConfirm}`);
  }
  if (
    !responseCopy.removeOnlyConfirm.includes(
      'The 1 message stays and attaches to the prompt above it'
    )
  ) {
    throw new Error(`Compare Only copy is wrong: ${responseCopy.removeOnlyConfirm}`);
  }
  console.log('✅ Delete and Only copy has one owner and keeps counts, roots and siblings straight');

  // Removing the head itself falls back to a surviving branch tip.
  roomManager.deleteMessage(onlyRoomId, ot.id, 'node');
  if (roomManager.getOrCreateRoom(onlyRoomId).config.activeLeafId !== of.id) {
    throw new Error('Removing the head node did not fall back to the surviving tip');
  }
  console.log('✅ Only-remove splices children onto the parent and keeps a valid branch tip');

  // Branch delete: a side branch goes back to its fork; the head's branch is refused.
  const branchRoomId = 'test-delete-branch-' + Date.now();
  const bq = roomManager.addMessage(branchRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Shared prompt',
  });
  const ba = roomManager.addMessage(branchRoomId, {
    parentId: bq.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Shared answer',
  });
  const leftTurn = roomManager.addMessage(branchRoomId, {
    parentId: ba.id,
    role: 'user',
    authorName: 'Alice',
    content: 'Left turn',
  });
  const leftLeaf = roomManager.addMessage(branchRoomId, {
    parentId: leftTurn.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Left answer',
  });
  roomManager.addMessage(branchRoomId, {
    parentId: leftLeaf.id,
    role: 'whisper',
    authorName: 'Bob',
    content: 'note on the left branch',
  });
  const rightTurn = roomManager.addMessage(branchRoomId, {
    parentId: ba.id,
    role: 'user',
    authorName: 'Bob',
    content: 'Right turn',
  });
  const rightLeaf = roomManager.addMessage(branchRoomId, {
    parentId: rightTurn.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Right answer',
  });

  // A teammate looking at the side branch blocks the delete until they look elsewhere.
  roomManager.joinRoom(branchRoomId, {
    ws: { readyState: 1, send: () => {} } as unknown as WebSocket,
    participant: { clientId: 'viewer_bob', name: 'Bob', color: '#22c55e' },
    roomId: branchRoomId,
  });
  roomManager.setViewedLeaf(branchRoomId, 'viewer_bob', leftLeaf.id);
  const viewerRefused = roomManager.deleteBranch(branchRoomId, leftLeaf.id);
  if (!('refused' in viewerRefused) || !viewerRefused.refused.includes('Bob')) {
    throw new Error('Deleting a branch a teammate is viewing was allowed');
  }
  roomManager.setViewedLeaf(branchRoomId, 'viewer_bob', null);

  // The head only means something on a tip: syncing everyone to a fork point resolves to
  // the newest tip below it instead of truncating the branch strip.
  const normalizedHead = roomManager.setActiveLeaf(branchRoomId, ba.id);
  if (normalizedHead !== rightLeaf.id) {
    throw new Error(
      `Syncing to a fork point should resolve to the newest tip ${rightLeaf.id}, got ${normalizedHead}`
    );
  }

  // The same helper the branch strip uses offers the side branch and not the head branch.
  const preDeleteRoom = roomManager.getOrCreateRoom(branchRoomId);
  const deletableIds = getDeletableBranchIds(
    preDeleteRoom.messages,
    preDeleteRoom.config.activeLeafId
  );
  if (!deletableIds.has(leftLeaf.id) || deletableIds.has(rightLeaf.id)) {
    throw new Error(
      `Branch strip eligibility is wrong: ${JSON.stringify(Array.from(deletableIds))}`
    );
  }

  const leftDeleted = roomManager.deleteBranch(branchRoomId, leftLeaf.id);
  if ('refused' in leftDeleted) {
    throw new Error(`Side branch delete was refused: ${leftDeleted.refused}`);
  }
  const branchRoom = roomManager.getOrCreateRoom(branchRoomId);
  if (branchRoom.messages.some((m) => m.id === leftTurn.id || m.id === leftLeaf.id)) {
    throw new Error('Side branch delete left nodes behind');
  }
  if (branchRoom.messages.length !== 4) {
    throw new Error(
      `Branch delete left ${branchRoom.messages.length} messages, expected the shared pair plus the right branch`
    );
  }
  if (branchRoom.config.activeLeafId !== rightLeaf.id) {
    throw new Error('Deleting a side branch moved the room head');
  }
  const branchContext = assembleLlmContext(branchRoom.messages, branchRoom.config.activeLeafId);
  if (branchContext.some((m) => m.content.includes('Left'))) {
    throw new Error('Deleted branch still reaches the LLM context');
  }

  if (!('refused' in roomManager.deleteBranch(branchRoomId, rightLeaf.id))) {
    throw new Error('Deleting the branch that holds the room head was allowed');
  }

  const linearRoomId = 'test-delete-branch-linear-' + Date.now();
  const lp = roomManager.addMessage(linearRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Only prompt',
  });
  const la = roomManager.addMessage(linearRoomId, {
    parentId: lp.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Only answer',
  });
  if (!('refused' in roomManager.deleteBranch(linearRoomId, la.id))) {
    throw new Error('Deleting the only branch (no fork) was allowed');
  }

  // A chip goes stale when a teammate keeps running from that leaf: the node is no
  // longer a tip, so its subtree now reaches newer turns - including the head ones.
  const staleRoomId = 'test-delete-branch-stale-' + Date.now();
  const sp = roomManager.addMessage(staleRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Root',
  });
  const sa = roomManager.addMessage(staleRoomId, {
    parentId: sp.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Shared answer',
  });
  const s1 = roomManager.addMessage(staleRoomId, {
    parentId: sa.id,
    role: 'user',
    authorName: 'Alice',
    content: 'Older branch prompt',
  });
  const s1a = roomManager.addMessage(staleRoomId, {
    parentId: s1.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Older branch answer',
  });
  const s2 = roomManager.addMessage(staleRoomId, {
    parentId: sa.id,
    role: 'user',
    authorName: 'Bob',
    content: 'Newer branch prompt',
  });
  const s2a = roomManager.addMessage(staleRoomId, {
    parentId: s2.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Newer branch answer',
  });
  // The chip was drawn for s1a while it was the tip; this next turn grows it.
  const s1b = roomManager.addMessage(staleRoomId, {
    parentId: s1a.id,
    role: 'user',
    authorName: 'Alice',
    content: 'Turn on the old tip',
  });
  const s1c = roomManager.addMessage(staleRoomId, {
    parentId: s1b.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Answer on the old tip',
  });

  const staleRefused = roomManager.deleteBranch(staleRoomId, s1a.id);
  if (!('refused' in staleRefused)) {
    throw new Error('Deleting a stale non-tip leaf was allowed and would have removed newer turns');
  }
  const staleRoom = roomManager.getOrCreateRoom(staleRoomId);
  if (staleRoom.messages.length !== 8) {
    throw new Error(`Stale branch delete removed messages despite the refusal (${staleRoom.messages.length} left)`);
  }
  if (!staleRoom.messages.some((m) => m.id === s1c.id)) {
    throw new Error('Stale branch delete removed the newest tip');
  }

  // A teammate watching a deleted message follows the surviving head, never a dead id.
  const repairRoomId = 'test-delete-view-repair-' + Date.now();
  const rp = roomManager.addMessage(repairRoomId, {
    parentId: null,
    role: 'user',
    authorName: 'Alice',
    content: 'Root',
  });
  const ra = roomManager.addMessage(repairRoomId, {
    parentId: rp.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Root answer',
  });
  const r1 = roomManager.addMessage(repairRoomId, {
    parentId: ra.id,
    role: 'user',
    authorName: 'Alice',
    content: 'Left prompt',
  });
  const r1a = roomManager.addMessage(repairRoomId, {
    parentId: r1.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Left answer',
  });
  const r2 = roomManager.addMessage(repairRoomId, {
    parentId: ra.id,
    role: 'user',
    authorName: 'Bob',
    content: 'Right prompt',
  });
  const r2a = roomManager.addMessage(repairRoomId, {
    parentId: r2.id,
    role: 'assistant',
    authorName: 'Model A',
    modelId: 'google/gemini-2.5-flash',
    content: 'Right answer',
  });
  roomManager.joinRoom(repairRoomId, {
    ws: { readyState: 1, send: () => {} } as unknown as WebSocket,
    participant: { clientId: 'viewer_repair', name: 'Bob', color: '#22c55e' },
    roomId: repairRoomId,
  });
  roomManager.setViewedLeaf(repairRoomId, 'viewer_repair', r1a.id);
  roomManager.deleteMessage(repairRoomId, r1.id);
  const repairedViewer = roomManager
    .getOrCreateRoom(repairRoomId)
    .participants.get('viewer_repair')?.participant.viewedLeafId;
  if (repairedViewer !== r2a.id) {
    throw new Error(`Participant view was not repaired after the delete: ${repairedViewer}`);
  }
  console.log(
    '✅ Branch delete trims a side branch, refuses the head, stale chips and live viewers'
  );
  console.log('✅ Deleting a message repairs teammates\' views onto the surviving head');
}

main().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
