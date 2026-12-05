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
 * Collects a message together with every descendant hanging below it: replies, follow-up
 * turns and whispers attached to those nodes. Pruning downward never leaves a dangling
 * parentId, which is why deletion works on a subtree instead of a single node.
 */
export function collectSubtreeIds(messages: MessageNode[], messageId: string): Set<string> {
  const removed = new Set<string>();
  if (!messages.some((m) => m.id === messageId)) return removed;

  removed.add(messageId);
  let grew = true;
  while (grew) {
    grew = false;
    for (const m of messages) {
      if (!removed.has(m.id) && m.parentId && removed.has(m.parentId)) {
        removed.add(m.id);
        grew = true;
      }
    }
  }
  return removed;
}

/**
 * Size of every node's subtree in one pass over a child index, so the delete UI can say
 * how much a click removes without re-walking the tree once per message.
 */
export function getSubtreeSizes(messages: MessageNode[]): Record<string, number> {
  const childrenByParent = new Map<string, MessageNode[]>();
  for (const m of messages) {
    if (!m.parentId) continue;
    const siblings = childrenByParent.get(m.parentId);
    if (siblings) siblings.push(m);
    else childrenByParent.set(m.parentId, [m]);
  }

  const sizes: Record<string, number> = {};
  const visiting = new Set<string>();
  const compute = (id: string): number => {
    if (sizes[id] !== undefined) return sizes[id];
    if (visiting.has(id)) return 0; // malformed cycle in a hand-edited room file
    visiting.add(id);
    let total = 1;
    for (const child of childrenByParent.get(id) ?? []) total += compute(child.id);
    visiting.delete(id);
    sizes[id] = total;
    return total;
  };

  for (const m of messages) compute(m.id);
  return sizes;
}

/**
 * Collects the nodes of one side branch: the leaf, its ancestors, up to (but not
 * including) the fork they grew from. Whispers don't count as children, so a node with
 * one real child and a note is not a fork. Returns an empty set when the branch has no
 * fork above it, i.e. it is the whole conversation.
 */
export function collectBranchIds(messages: MessageNode[], leafId: string): Set<string> {
  const byId = buildMessageMap(messages);
  const realChildren = new Map<string, number>();
  for (const m of messages) {
    if (m.role === 'whisper' || !m.parentId) continue;
    realChildren.set(m.parentId, (realChildren.get(m.parentId) ?? 0) + 1);
  }

  const branch = new Set<string>();
  let current = byId.get(leafId);
  if (!current || current.role === 'whisper') return branch;

  while (current) {
    branch.add(current.id);
    const parent: MessageNode | undefined = current.parentId
      ? byId.get(current.parentId)
      : undefined;
    if (!parent) return new Set<string>();
    if ((realChildren.get(parent.id) ?? 0) > 1) return branch;
    current = parent;
  }

  return new Set<string>();
}

/**
 * The one branch-delete policy: the server enforces this result, and the client uses the
 * same call to decide whether the trash is worth showing. Keeping the rules here stops
 * the two sides from drifting apart (a drift that once let a stale chip delete newer turns).
 */
export function checkBranchDelete(
  messages: MessageNode[],
  leafId: string,
  activeLeafId: string | null,
  viewers: Array<{ name: string; leafId?: string | null }> = [],
  /** Callers checking every leaf can pass the tip set instead of rescanning per call. */
  knownTips?: Set<string>
): { removed: Set<string> } | { refusal: string } {
  const leaf = messages.find((m) => m.id === leafId);
  if (!leaf || leaf.role === 'whisper') {
    return { refusal: 'That branch no longer exists.' };
  }

  // A stale chip can name a node that has since grown children. Its subtree now reaches
  // the newer tips, so only a current tip is a branch.
  const isTip = knownTips
    ? knownTips.has(leafId)
    : getAllBranchLeaves(messages).some((tip) => tip.id === leafId);
  if (!isTip) {
    return { refusal: 'That branch changed since it was picked; choose it again.' };
  }

  const branchIds = collectBranchIds(messages, leafId);
  if (branchIds.size === 0) {
    return { refusal: 'That branch has no fork above it; delete its messages instead.' };
  }

  const root = messages.find(
    (m) => branchIds.has(m.id) && (!m.parentId || !branchIds.has(m.parentId))
  );
  if (!root) return { refusal: 'That branch no longer exists.' };

  // Guard the set that actually goes, not just the fork-to-leaf path: whispers on the
  // branch and any subtree below the root go with it.
  const removed = collectSubtreeIds(messages, root.id);
  if (activeLeafId && removed.has(activeLeafId)) {
    return { refusal: 'That branch holds the room head; move the room to another branch.' };
  }
  for (const viewer of viewers) {
    if (viewer.leafId && removed.has(viewer.leafId)) {
      return { refusal: `${viewer.name} is viewing that branch.` };
    }
  }

  return { removed };
}

/**
 * Which current tips the trash should be offered for, in one pass over the leaves. Same
 * policy as the server; precomputing the tip set keeps the strip cheap during streaming.
 */
export function getDeletableBranchIds(
  messages: MessageNode[],
  activeLeafId: string | null,
  viewers: Array<{ name: string; leafId?: string | null }> = []
): Set<string> {
  const tips = getAllBranchLeaves(messages);
  const tipIds = new Set(tips.map((tip) => tip.id));
  const deletable = new Set<string>();
  for (const tip of tips) {
    if ('removed' in checkBranchDelete(messages, tip.id, activeLeafId, viewers, tipIds)) {
      deletable.add(tip.id);
    }
  }
  return deletable;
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
