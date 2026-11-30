'use client';

import React, { useState } from 'react';
import { Check, Copy, Terminal, Code2 } from 'lucide-react';

interface CodeBlockProps {
  className?: string;
  children?: React.ReactNode;
}

export function CodeBlock({ className, children }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  // Extract raw text from children
  const rawText = React.Children.toArray(children)
    .map((child) => (typeof child === 'string' ? child : ''))
    .join('')
    .replace(/\n$/, '');

  // Extract language from className (e.g., "language-typescript")
  const match = /language-(\w+)/.exec(className || '');
  const langRaw = match ? match[1] : '';

  // Friendly language display names
  const langDisplayMap: Record<string, string> = {
    js: 'JavaScript',
    javascript: 'JavaScript',
    ts: 'TypeScript',
    typescript: 'TypeScript',
    py: 'Python',
    python: 'Python',
    rb: 'Ruby',
    ruby: 'Ruby',
    rs: 'Rust',
    rust: 'Rust',
    go: 'Go',
    golang: 'Go',
    java: 'Java',
    cpp: 'C++',
    c: 'C',
    cs: 'C#',
    csharp: 'C#',
    php: 'PHP',
    swift: 'Swift',
    kotlin: 'Kotlin',
    sh: 'Bash',
    bash: 'Bash',
    shell: 'Shell',
    zsh: 'Zsh',
    powershell: 'PowerShell',
    sql: 'SQL',
    json: 'JSON',
    yaml: 'YAML',
    yml: 'YAML',
    html: 'HTML',
    css: 'CSS',
    markdown: 'Markdown',
    md: 'Markdown',
    dockerfile: 'Dockerfile',
  };

  const displayLang = langDisplayMap[langRaw.toLowerCase()] || langRaw.toUpperCase() || 'Code';

  const handleCopy = () => {
    if (!rawText) return;
    navigator.clipboard.writeText(rawText);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  // If this is an inline code snippet (no language and single line)
  const isInline = !className && !rawText.includes('\n');
  if (isInline) {
    return (
      <code className="rounded bg-dark-900/90 px-1.5 py-0.5 font-mono text-[11px] text-indigo-300 border border-dark-750">
        {children}
      </code>
    );
  }

  const isTerminal = ['bash', 'sh', 'shell', 'zsh', 'powershell'].includes(langRaw.toLowerCase());

  return (
    <div className="relative my-3 rounded-xl border border-dark-700 bg-dark-950 overflow-hidden shadow-md group">
      {/* Code Header Bar */}
      <div className="flex items-center justify-between border-b border-dark-800 bg-dark-900/90 px-3.5 py-1.5 text-xs">
        <div className="flex items-center gap-2">
          {isTerminal ? (
            <Terminal className="h-3.5 w-3.5 text-emerald-400" />
          ) : (
            <Code2 className="h-3.5 w-3.5 text-indigo-400" />
          )}
          <span className="font-mono text-[11px] font-semibold text-gray-300 tracking-wide">
            {displayLang}
          </span>
        </div>

        <button
          onClick={handleCopy}
          className="flex items-center gap-1 rounded-md border border-dark-700 bg-dark-850 px-2 py-0.5 text-[11px] font-medium text-gray-400 hover:border-dark-600 hover:bg-dark-800 hover:text-white transition"
          title="Copy code to clipboard"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              <span className="text-emerald-400 font-semibold">Copied!</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>

      {/* Code Content */}
      <div className="overflow-x-auto p-3.5 text-xs leading-relaxed font-mono text-gray-200">
        <pre className="!bg-transparent !p-0 !m-0 !border-0 font-mono">
          <code className={className}>{children}</code>
        </pre>
      </div>
    </div>
  );
}
