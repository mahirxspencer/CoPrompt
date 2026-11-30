'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import {
  Share2,
  Settings,
  Download,
  Users,
  Check,
  Sparkles,
  FileText,
  FileCode,
  Radio,
  Keyboard
} from 'lucide-react';
import { Participant, MessageNode, MarginComment, RoomConfig } from '@/types/room';
import { exportRoomToMarkdown, exportRoomToJson, downloadTextFile } from '@/lib/exportUtils';

interface HeaderProps {
  roomId: string;
  participants: Participant[];
  currentParticipant: Participant | null;
  hasApiKey: boolean;
  onOpenSettings: () => void;
  onOpenShortcuts?: () => void;
  config: RoomConfig;
  messages: MessageNode[];
  marginComments: MarginComment[];
  systemPrompt?: string;
  isGenerating?: boolean;
}

export function Header({
  roomId,
  participants,
  currentParticipant,
  hasApiKey,
  onOpenSettings,
  onOpenShortcuts,
  config,
  messages,
  marginComments,
  systemPrompt,
  isGenerating,
}: HeaderProps) {
  const [copied, setCopied] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);

  const handleCopyLink = () => {
    if (typeof window !== 'undefined') {
      navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleExportMarkdown = () => {
    const md = exportRoomToMarkdown(roomId, config, messages, marginComments, systemPrompt);
    downloadTextFile(`coprompt-${roomId}.md`, md, 'text/markdown');
    setShowExportMenu(false);
  };

  const handleExportJson = () => {
    const json = exportRoomToJson(roomId, config, messages, marginComments, systemPrompt);
    downloadTextFile(`coprompt-${roomId}.json`, json, 'application/json');
    setShowExportMenu(false);
  };

  return (
    <header className="relative z-30 flex h-14 items-center justify-between border-b border-dark-750 bg-dark-900/95 px-4 backdrop-blur-md">
      {/* Brand & Room ID */}
      <div className="flex items-center gap-3">
        <Link href="/" className="flex items-center gap-2 group">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-tr from-indigo-600 to-violet-500 shadow-md shadow-indigo-600/30 group-hover:scale-105 transition">
            <Sparkles className="h-4 w-4 text-white" />
          </div>
          <span className="font-bold text-base tracking-tight text-white group-hover:text-indigo-300 transition">
            CoPrompt
          </span>
        </Link>

        <div className="h-4 w-px bg-dark-700" />

        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-md border border-dark-700 bg-dark-850 px-2.5 py-1 text-xs">
            <Radio className="h-3 w-3 text-emerald-400 animate-pulse" />
            <span className="font-mono text-gray-300 font-medium">#{roomId}</span>
          </div>

          <button
            onClick={handleCopyLink}
            className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
              copied
                ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-400'
                : 'border-dark-700 bg-dark-850 text-gray-300 hover:border-dark-600 hover:bg-dark-800 hover:text-white'
            }`}
            title="Copy invite link to share with collaborators"
          >
            {copied ? (
              <>
                <Check className="h-3 w-3 text-emerald-400" />
                <span>Copied Link!</span>
              </>
            ) : (
              <>
                <Share2 className="h-3 w-3" />
                <span>Invite</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Center status indicator (if generating) */}
      {isGenerating && (
        <div className="hidden md:flex items-center gap-2 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3 py-1 text-xs text-indigo-300 animate-pulse">
          <div className="h-2 w-2 rounded-full bg-indigo-400 animate-ping" />
          <span>Generating AI Response...</span>
        </div>
      )}

      {/* Right Controls */}
      <div className="flex items-center gap-3">
        {/* Live Participant Avatar Stack */}
        <div className="flex items-center -space-x-2">
          {participants.map((p) => {
            const isMe = p.clientId === currentParticipant?.clientId;
            return (
              <div
                key={p.clientId}
                title={`${p.name}${isMe ? ' (You)' : ''}`}
                style={{ backgroundColor: p.color }}
                className="relative flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold text-white shadow-sm ring-2 ring-dark-900 transition transform hover:scale-125 hover:z-20 cursor-default"
              >
                {p.name.charAt(0).toUpperCase()}
                {isMe && (
                  <span className="absolute -bottom-0.5 -right-0.5 h-2 w-2 rounded-full bg-emerald-400 ring-1 ring-dark-900" />
                )}
              </div>
            );
          })}
          {participants.length === 0 && (
            <div className="flex h-7 items-center gap-1.5 rounded-full border border-dark-700 bg-dark-850 px-2 text-xs text-gray-400">
              <Users className="h-3.5 w-3.5" />
              <span>1</span>
            </div>
          )}
        </div>

        {/* Export Dropdown */}
        <div className="relative">
          <button
            onClick={() => setShowExportMenu(!showExportMenu)}
            className="flex items-center gap-1.5 rounded-lg border border-dark-750 bg-dark-850 px-2.5 py-1.5 text-xs font-medium text-gray-300 hover:bg-dark-800 hover:text-white transition"
          >
            <Download className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Export</span>
          </button>

          {showExportMenu && (
            <div className="absolute right-0 mt-2 w-48 rounded-xl border border-dark-700 bg-dark-850 p-1.5 shadow-xl z-50">
              <button
                onClick={handleExportMarkdown}
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-xs text-gray-300 hover:bg-dark-750 hover:text-white transition"
              >
                <FileText className="h-3.5 w-3.5 text-indigo-400" />
                <span>Export Markdown (.md)</span>
              </button>
              <button
                onClick={handleExportJson}
                className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-xs text-gray-300 hover:bg-dark-750 hover:text-white transition"
              >
                <FileCode className="h-3.5 w-3.5 text-emerald-400" />
                <span>Export JSON (.json)</span>
              </button>
            </div>
          )}
        </div>

        {/* Keyboard Shortcuts Button */}
        {onOpenShortcuts && (
          <button
            onClick={onOpenShortcuts}
            className="flex items-center gap-1.5 rounded-lg border border-dark-750 bg-dark-850 p-2 text-xs font-medium text-gray-300 hover:bg-dark-800 hover:text-white transition"
            title="Keyboard Shortcuts (?)"
          >
            <Keyboard className="h-3.5 w-3.5" />
          </button>
        )}

        {/* Settings / BYOK Button */}
        <button
          onClick={onOpenSettings}
          className="relative flex items-center gap-1.5 rounded-lg border border-dark-750 bg-dark-850 px-2.5 py-1.5 text-xs font-medium text-gray-300 hover:bg-dark-800 hover:text-white transition"
        >
          <Settings className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">API Key</span>
          {hasApiKey ? (
            <span className="h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-emerald-500/20" title="API key configured" />
          ) : (
            <span className="h-2 w-2 rounded-full bg-amber-400 ring-2 ring-amber-500/20" title="API key missing" />
          )}
        </button>
      </div>
    </header>
  );
}
