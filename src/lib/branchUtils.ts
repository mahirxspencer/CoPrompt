import { MessageNode } from '@/types/room';

/**
 * Builds a map of message ID to MessageNode
 */
export function buildMessageMap(messages: MessageNode[]): Map<string, MessageNode> {
  const map = new Map<string, MessageNode>();
  for (const m of messages) {
    map.set(m.id, m);
  }
  return map;
}

/**
 * Traverses from a leaf node up to root, returning the linear conversation chain in chronological order.
 */
export function getActiveBranchPath(
  messages: MessageNode[],
  activeLeafId: string | null
): MessageNode[] {
  if (messages.length === 0) return [];
  const treeMessages = messages.filter((m) => m.role !== 'whisper');
  const pool = treeMessages.length > 0 ? treeMessages : messages;
  const map = buildMessageMap(pool);

  let currentId: string | null = activeLeafId;

  // If no active leaf is specified or not found, pick the most recent node
  if (!currentId || !map.has(currentId)) {
    const sorted = [...pool].sort((a, b) => b.createdAt - a.createdAt);
    currentId = sorted[0].id;
  }

  const path: MessageNode[] = [];
  const visited = new Set<string>();

  while (currentId && map.has(currentId) && !visited.has(currentId)) {
    visited.add(currentId);
    const node: MessageNode | undefined = map.get(currentId);
    if (!node) break;
    path.push(node);
    currentId = node.parentId;
  }

  // Reverse so it's root -> leaf
  return path.reverse();
}

/**
 * Returns all messages to display in the conversation thread for the active branch,
 * including tree messages and any whispers attached along the active path.
 */
export function getVisibleBranchMessages(
  messages: MessageNode[],
  activeLeafId: string | null
): MessageNode[] {
  if (messages.length === 0) return [];
  const linearChain = getActiveBranchPath(messages, activeLeafId);
  const chainIds = new Set(linearChain.map((m) => m.id));

  // Include whispers attached to any node in the active path (or root if branch starts at root)
  const whispers = messages.filter((m) => {
    if (m.role !== 'whisper') return false;
    return m.parentId === null || chainIds.has(m.parentId);
  });

  const combined = [...linearChain, ...whispers];
  return combined.sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Finds all leaf nodes (terminal nodes of conversation branches).
 * Only non-whisper messages determine conversation tree branches.
 */
export function getAllBranchLeaves(messages: MessageNode[]): MessageNode[] {
  const treeNodes = messages.filter((m) => m.role !== 'whisper');
  if (treeNodes.length === 0) return [];
  const parentIds = new Set<string>();
  for (const m of treeNodes) {
    if (m.parentId) {
      parentIds.add(m.parentId);
    }
  }

  // Any message whose ID is never referenced as a parent is a leaf
  return treeNodes.filter((m) => !parentIds.has(m.id));
}

/**
 * Checks if a message has multiple children (is a fork point).
 */
export function getChildMessages(messages: MessageNode[], messageId: string): MessageNode[] {
  return messages.filter((m) => m.parentId === messageId);
}

/**
 * Assembles LLM context messages strictly excluding whispers and margin comments.
 */
export function assembleLlmContext(
  messages: MessageNode[],
  activeLeafId: string | null,
  systemPrompt?: string
): Array<{ role: 'system' | 'user' | 'assistant'; content: string }> {
  const branch = getActiveBranchPath(messages, activeLeafId);
  const result: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [];

  if (systemPrompt && systemPrompt.trim()) {
    result.push({
      role: 'system',
      content: systemPrompt.trim(),
    });
  }

  for (const node of branch) {
    // STRICT RULE: Whispers are NEVER sent to the LLM!
    if (node.role === 'whisper') continue;
    if (node.role === 'user' || node.role === 'assistant') {
      result.push({
        role: node.role,
        content: node.content,
      });
    }
  }

  return result;
}
