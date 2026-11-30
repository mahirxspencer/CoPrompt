'use client';

import React from 'react';
import { X, Command, Keyboard } from 'lucide-react';

interface ShortcutsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export function ShortcutsModal({ isOpen, onClose }: ShortcutsModalProps) {
  if (!isOpen) return null;

  const isMac = typeof window !== 'undefined' && navigator.platform.toUpperCase().indexOf('MAC') >= 0;
  const modKey = isMac ? '⌘' : 'Ctrl';

  const shortcuts = [
    {
      combo: [`${modKey}`, 'Enter'],
      action: 'Run Prompt (AI Mode) or Post Whisper',
      description: 'Executes the LLM stream or sends human-only whisper.',
    },
    {
      combo: [`${modKey}`, 'Shift', 'W'],
      action: 'Toggle Whisper Mode',
      description: 'Quickly switch between Send to AI and Whisper (Human Only).',
    },
    {
      combo: [`${modKey}`, 'B'],
      action: 'Toggle Sidebar',
      description: 'Expand or collapse the left parameters and system context panel.',
    },
    {
      combo: ['?'],
      action: 'Keyboard Shortcuts',
      description: 'Show this shortcuts cheat sheet dialog.',
    },
    {
      combo: ['Esc'],
      action: 'Close Modal / Cancel',
      description: 'Dismiss any open dialog or comment box.',
    },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="relative w-full max-w-lg rounded-2xl border border-dark-700 bg-dark-850 p-6 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between pb-4 border-b border-dark-750">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-indigo-600/20 text-indigo-400">
              <Keyboard className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">Keyboard Shortcuts</h2>
              <p className="text-xs text-gray-400">Supercharge your CoPrompt collaboration</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-gray-400 hover:bg-dark-750 hover:text-white transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Shortcuts List */}
        <div className="mt-4 space-y-3">
          {shortcuts.map((s, idx) => (
            <div
              key={idx}
              className="flex items-center justify-between rounded-xl border border-dark-750/70 bg-dark-900/60 p-3 hover:border-dark-600 transition"
            >
              <div className="space-y-0.5">
                <div className="text-xs font-semibold text-gray-200">{s.action}</div>
                <div className="text-[11px] text-gray-400">{s.description}</div>
              </div>

              <div className="flex items-center gap-1 shrink-0 ml-4">
                {s.combo.map((key, kIdx) => (
                  <kbd
                    key={kIdx}
                    className="flex h-6 min-w-6 items-center justify-center rounded-md border border-dark-650 bg-dark-800 px-1.5 font-mono text-[11px] font-semibold text-gray-200 shadow-sm"
                  >
                    {key}
                  </kbd>
                ))}
              </div>
            </div>
          ))}
        </div>

        {/* Footer tip */}
        <div className="mt-5 text-center text-xs text-gray-500">
          Press <kbd className="rounded border border-dark-700 bg-dark-800 px-1.5 py-0.5 text-[10px] font-mono text-gray-300">Esc</kbd> anytime to return to your workspace
        </div>
      </div>
    </div>
  );
}
