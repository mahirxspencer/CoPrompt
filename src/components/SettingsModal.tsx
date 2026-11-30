'use client';

import React, { useState, useEffect } from 'react';
import { X, Key, User, Palette, CheckCircle, ExternalLink } from 'lucide-react';
import { Participant, ApiProviderChoice } from '@/types/room';
import { PARTICIPANT_COLORS } from '@/lib/colors';

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  participant: Participant | null;
  onUpdateParticipant: (name: string, color: string) => void;
  apiKey: string;
  apiProvider: ApiProviderChoice;
  onSaveApiKey: (key: string, provider: ApiProviderChoice) => void;
}

export function SettingsModal({
  isOpen,
  onClose,
  participant,
  onUpdateParticipant,
  apiKey,
  apiProvider,
  onSaveApiKey,
}: SettingsModalProps) {
  const [keyInput, setKeyInput] = useState(apiKey);
  const [providerInput, setProviderInput] = useState<ApiProviderChoice>(apiProvider);
  const [nameInput, setNameInput] = useState(participant?.name || '');
  const [selectedColor, setSelectedColor] = useState(participant?.color || PARTICIPANT_COLORS[0]);
  const [savedToast, setSavedToast] = useState(false);

  useEffect(() => {
    setKeyInput(apiKey);
  }, [apiKey]);

  useEffect(() => {
    setProviderInput(apiProvider);
  }, [apiProvider]);

  useEffect(() => {
    if (participant) {
      setNameInput(participant.name);
      setSelectedColor(participant.color);
    }
  }, [participant]);

  if (!isOpen) return null;

  const handleSave = () => {
    onSaveApiKey(keyInput.trim(), providerInput);
    if (nameInput.trim()) {
      onUpdateParticipant(nameInput.trim(), selectedColor);
    }
    setSavedToast(true);
    setTimeout(() => {
      setSavedToast(false);
      onClose();
    }, 600);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="relative w-full max-w-lg rounded-2xl border border-dark-600 bg-dark-850 p-6 shadow-2xl">
        <div className="flex items-center justify-between border-b border-dark-700 pb-4">
          <div className="flex items-center gap-2">
            <Key className="h-5 w-5 text-indigo-400" />
            <h2 className="text-lg font-semibold text-white">Workbench Settings</h2>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-gray-400 hover:bg-dark-750 hover:text-white transition"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="mt-5 space-y-6">
          {/* BYOK Section */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold uppercase tracking-wider text-gray-300">
                API Key (BYOK)
              </label>
              <a
                href="https://openrouter.ai/keys"
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 text-xs text-indigo-400 hover:text-indigo-300 transition"
              >
                <span>Get API Key</span>
                <ExternalLink className="h-3 w-3" />
              </a>
            </div>
            <input
              type="password"
              placeholder="sk-or-v1-... or AIza..."
              value={keyInput}
              onChange={(e) => setKeyInput(e.target.value)}
              className="w-full rounded-lg border border-dark-600 bg-dark-800 px-3.5 py-2.5 text-sm text-gray-100 placeholder-gray-500 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 font-mono"
            />
            <div className="space-y-1.5">
              <span className="text-xs text-gray-400">Provider</span>
              <div className="flex items-center gap-1 rounded-lg border border-dark-600 bg-dark-800 p-0.5">
                {(['auto', 'openrouter', 'google'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setProviderInput(value)}
                    className={`flex-1 rounded-md px-2 py-1 text-[11px] font-semibold transition ${
                      providerInput === value
                        ? 'bg-indigo-600 text-white'
                        : 'text-gray-400 hover:text-white'
                    }`}
                  >
                    {value === 'auto' ? 'Auto-detect' : value === 'openrouter' ? 'OpenRouter' : 'Google AI Studio'}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-xs text-gray-400 leading-relaxed">
              Supports OpenRouter (<code className="text-indigo-300">sk-or-v1-…</code>) and Google AI Studio (<code className="text-indigo-300">AIza…</code> / <code className="text-indigo-300">AQ.…</code>) keys. With a Google key, choose a Gemini model — other presets need an OpenRouter key.
            </p>
            <p className="text-xs text-gray-500 leading-relaxed">
              Your key is saved only in your local browser (<code className="text-indigo-300">localStorage</code>) and ephemeral memory. It is never stored in the database.
            </p>
          </div>

          {/* Participant Profile */}
          <div className="space-y-4 border-t border-dark-700 pt-4">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-300">
              Your Profile (Multiplayer Cursors)
            </label>

            <div className="space-y-1.5">
              <span className="text-xs text-gray-400">Display Name</span>
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <User className="absolute left-3 top-2.5 h-4 w-4 text-gray-500" />
                  <input
                    type="text"
                    value={nameInput}
                    onChange={(e) => setNameInput(e.target.value)}
                    placeholder="e.g. Alex"
                    className="w-full rounded-lg border border-dark-600 bg-dark-800 pl-9 pr-3.5 py-2 text-sm text-gray-100 placeholder-gray-500 focus:border-indigo-500 focus:outline-none"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Palette className="h-4 w-4 text-gray-400" />
                <span className="text-xs text-gray-400">Presence & Cursor Color</span>
              </div>
              <div className="flex flex-wrap gap-2.5 pt-1">
                {PARTICIPANT_COLORS.map((color) => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => setSelectedColor(color)}
                    style={{ backgroundColor: color }}
                    className={`h-7 w-7 rounded-full border-2 transition transform hover:scale-110 ${
                      selectedColor === color ? 'border-white ring-2 ring-indigo-500 scale-105' : 'border-transparent'
                    }`}
                  />
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-7 flex items-center justify-end gap-3 border-t border-dark-700 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-4 py-2 text-sm font-medium text-gray-400 hover:bg-dark-750 hover:text-white transition"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            className="flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500 active:scale-95 transition shadow-lg shadow-indigo-600/30"
          >
            {savedToast ? (
              <>
                <CheckCircle className="h-4 w-4" />
                <span>Saved!</span>
              </>
            ) : (
              <span>Save Changes</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
