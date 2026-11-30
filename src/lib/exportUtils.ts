import { MessageNode, RoomConfig, MarginComment } from '@/types/room';
import { getVisibleBranchMessages } from './branchUtils';
import { estimateCostUsd, formatTokens, formatUsd, summarizeUsage } from './pricing';

export function exportRoomToMarkdown(
  roomId: string,
  config: RoomConfig,
  messages: MessageNode[],
  marginComments: MarginComment[],
  systemPrompt?: string
): string {
  // Visible branch includes whispers attached to the active path; the plain branch
  // walk excludes them, which used to drop every human-only note from the export.
  const branch = getVisibleBranchMessages(messages, config.activeLeafId);
  const commentsByMessage = new Map<string, MarginComment[]>();
  for (const c of marginComments) {
    const list = commentsByMessage.get(c.messageId) || [];
    list.push(c);
    commentsByMessage.set(c.messageId, list);
  }

  const lines: string[] = [
    `# CoPrompt Session Export: Room ${roomId}`,
    `*Exported on ${new Date().toLocaleString()}*`,
    '',
    `**Model A:** \`${config.modelA}\` | **Model B:** \`${config.modelB}\` | **Temperature:** \`${config.temperature}\``,
    '',
  ];

  if (systemPrompt && systemPrompt.trim()) {
    lines.push('## System Instructions');
    lines.push('```text');
    lines.push(systemPrompt.trim());
    lines.push('```');
    lines.push('');
  }

  lines.push('## Conversation History (Active Branch)');
  lines.push('');

  for (const msg of branch) {
    const author = msg.authorName || 'Anonymous';
    const timestamp = new Date(msg.createdAt).toLocaleTimeString();

    if (msg.role === 'user') {
      lines.push(`### 👤 ${author} (${timestamp})`);
      lines.push(msg.content);
      lines.push('');
    } else if (msg.role === 'assistant') {
      const modelTag = msg.modelId ? ` [${msg.modelId}]` : '';
      lines.push(`### 🤖 Assistant${modelTag} (${timestamp})`);
      lines.push(msg.content);
      if (msg.usage) {
        const cost = formatUsd(
          estimateCostUsd(msg.modelId, msg.usage.promptTokens, msg.usage.completionTokens)
        );
        lines.push(
          `*Tokens: ${formatTokens(msg.usage.promptTokens)} in / ${formatTokens(
            msg.usage.completionTokens
          )} out · ${cost}${msg.isDemo ? ' · demo (not billed)' : ''}*`
        );
      }
      lines.push('');
    } else if (msg.role === 'whisper') {
      lines.push(`> 🤫 **Whisper from ${author}** (${timestamp})`);
      lines.push(`> ${msg.content.replace(/\n/g, '\n> ')}`);
      lines.push('');
    }

    const comments = commentsByMessage.get(msg.id);
    if (comments && comments.length > 0) {
      lines.push('*(Margin Comment Threads)*');
      const byId = new Map(comments.map((c) => [c.id, c]));
      const roots = comments.filter((c) => !c.parentCommentId || !byId.has(c.parentCommentId));
      for (const root of roots) {
        const status = root.resolved ? ' [Resolved]' : '';
        lines.push(`- **${root.authorName}**${status}: ${root.text}`);
        const replies = comments.filter((c) => c.parentCommentId === root.id);
        for (const reply of replies) {
          lines.push(`  - **${reply.authorName}**: ${reply.text}`);
        }
      }
      lines.push('');
    }
  }

  const usage = summarizeUsage(messages);
  if (usage.calls > 0 || usage.demoCalls > 0) {
    lines.push('## Usage (approximate)');
    lines.push('');
    if (usage.calls > 0) {
      lines.push(
        `- Live: ${usage.calls} call${usage.calls === 1 ? '' : 's'} · ${formatTokens(
          usage.promptTokens
        )} in / ${formatTokens(usage.completionTokens)} out · ${formatUsd(usage.costUsd)}`
      );
    }
    if (usage.demoCalls > 0) {
      lines.push(
        `- Demo (not billed): ${usage.demoCalls} run${usage.demoCalls === 1 ? '' : 's'} · ${formatTokens(
          usage.demoTokens
        )} tok · ~${formatUsd(usage.demoCostUsd)}`
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function exportRoomToJson(
  roomId: string,
  config: RoomConfig,
  messages: MessageNode[],
  marginComments: MarginComment[],
  systemPrompt?: string
): string {
  return JSON.stringify(
    {
      roomId,
      exportedAt: new Date().toISOString(),
      config,
      systemPrompt,
      messages,
      marginComments,
    },
    null,
    2
  );
}

export function downloadTextFile(filename: string, content: string, mimeType = 'text/plain') {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
