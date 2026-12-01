import { spawn, execSync } from 'child_process';
import net from 'net';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { assembleLlmContext, getActiveBranchPath } from './src/lib/branchUtils';
import { MessageNode, MarginComment } from './src/types/room';
import { roomManager } from './server/roomManager';
import { streamSingleModelResponse } from './server/llmStreamer';
import { estimateCostUsd, summarizeUsage } from './src/lib/pricing';
import { yjsPersistence } from './server/yjsPersistence';
import { persistence } from './server/persistence';
import { DEFAULT_CONFIG, getModelSelectOptions, PRESET_MODELS } from './src/lib/constants';
import { seedSystemPrompt } from './src/lib/seedSystemPrompt';
import { exportRoomToMarkdown } from './src/lib/exportUtils';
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

async function main() {
  const TEST_PORT = await getAvailablePort();
  const roomWsUrl = `ws://localhost:${TEST_PORT}/ws`;
  const yjsWsUrl = `ws://localhost:${TEST_PORT}/yjs`;

  console.log('🚀 Launching test CoPrompt server on port', TEST_PORT);

  const serverProc = spawn('npx', ['tsx', 'server/index.ts'], {
    env: { ...process.env, PORT: String(TEST_PORT) },
    shell: true,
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
}

// 7. Test interrupted-stream recovery and in-place retry
async function testInterruptedStreamRecovery() {
  console.log('\n--- 7. Testing Interrupted Stream Recovery & Retry ---');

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

main().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
