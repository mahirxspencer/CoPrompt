'use client';

import React, { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import {
  Sparkles,
  Users,
  ArrowRight,
  Bot,
  Zap,
  EyeOff,
  GitBranch,
  Key,
  ShieldCheck,
  CheckCircle2
} from 'lucide-react';
import { getRandomFunName, getRandomParticipantColor, generateShortId, PARTICIPANT_COLORS } from '@/lib/colors';

export default function LandingPage() {
  const router = useRouter();
  const [name, setName] = useState('');
  const [selectedColor, setSelectedColor] = useState(PARTICIPANT_COLORS[0]);
  const [joinCode, setJoinCode] = useState('');
  const [recentRooms, setRecentRooms] = useState<string[]>([]);
  const [apiKey, setApiKey] = useState('');

  useEffect(() => {
    // Load persisted profile or generate default
    const savedName = localStorage.getItem('coprompt_user_name');
    const savedColor = localStorage.getItem('coprompt_user_color');
    const savedKey = localStorage.getItem('coprompt_api_key');
    const savedRecent = localStorage.getItem('coprompt_recent_rooms');

    if (savedName) setName(savedName);
    else setName(getRandomFunName());

    if (savedColor) setSelectedColor(savedColor);
    else setSelectedColor(getRandomParticipantColor());

    if (savedKey) setApiKey(savedKey);
    if (savedRecent) {
      try {
        setRecentRooms(JSON.parse(savedRecent));
      } catch {}
    }
  }, []);

  const saveProfile = () => {
    localStorage.setItem('coprompt_user_name', name.trim() || getRandomFunName());
    localStorage.setItem('coprompt_user_color', selectedColor);
    if (apiKey.trim()) {
      localStorage.setItem('coprompt_api_key', apiKey.trim());
    }
  };

  const handleCreateRoom = () => {
    saveProfile();
    const newRoomId = generateShortId(6);

    // Save to recents
    const updated = [newRoomId, ...recentRooms.filter((r) => r !== newRoomId)].slice(0, 5);
    localStorage.setItem('coprompt_recent_rooms', JSON.stringify(updated));

    router.push(`/room/${newRoomId}`);
  };

  const handleJoinRoom = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = joinCode.trim().replace(/^#/, '');
    if (!clean) return;

    saveProfile();
    const updated = [clean, ...recentRooms.filter((r) => r !== clean)].slice(0, 5);
    localStorage.setItem('coprompt_recent_rooms', JSON.stringify(updated));

    router.push(`/room/${clean}`);
  };

  return (
    <main className="flex min-h-screen flex-col items-center justify-center px-4 py-12 relative overflow-hidden bg-dark-900">
      {/* Background glow effects */}
      <div className="absolute top-1/4 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[600px] h-[350px] bg-gradient-to-tr from-indigo-600/20 to-violet-600/10 blur-[120px] rounded-full pointer-events-none" />

      <div className="relative z-10 w-full max-w-xl text-center space-y-8">
        {/* Hero Badge */}
        <div className="inline-flex items-center gap-2 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-1 text-xs font-medium text-indigo-300">
          <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
          <span>Real-Time Multiplayer AI Studio</span>
        </div>

        {/* Title */}
        <div className="space-y-3">
          <h1 className="text-4xl sm:text-5xl font-extrabold tracking-tight text-white">
            CoPrompt
          </h1>
          <p className="text-base text-gray-400 max-w-md mx-auto leading-relaxed">
            Instant-link multiplayer AI playground. Co-edit prompts with live cursors, compare models side-by-side, and whisper without polluting the context.
          </p>
        </div>

        {/* Action Card */}
        <div className="rounded-3xl border border-dark-700 bg-dark-850/90 p-6 sm:p-8 shadow-2xl backdrop-blur-xl text-left space-y-6">
          {/* Identity Form */}
          <div className="space-y-3">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-300">
              Your Display Name
            </label>
            <div className="flex items-center gap-3">
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="Enter your name"
                className="flex-1 rounded-xl border border-dark-600 bg-dark-800 px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:border-indigo-500 focus:outline-none"
              />
              <div className="flex items-center gap-1.5">
                {PARTICIPANT_COLORS.slice(0, 5).map((color) => (
                  <button
                    key={color}
                    type="button"
                    onClick={() => setSelectedColor(color)}
                    style={{ backgroundColor: color }}
                    className={`h-6 w-6 rounded-full transition transform hover:scale-110 ${
                      selectedColor === color ? 'ring-2 ring-white scale-110' : 'opacity-70'
                    }`}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Primary Create Button */}
          <button
            onClick={handleCreateRoom}
            className="w-full flex items-center justify-center gap-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-violet-600 py-3.5 text-sm font-semibold text-white shadow-lg shadow-indigo-600/30 hover:from-indigo-500 hover:to-violet-500 active:scale-[0.99] transition"
          >
            <Users className="h-4 w-4" />
            <span>Create New Room</span>
            <ArrowRight className="h-4 w-4 ml-1" />
          </button>

          {/* Join Existing Room */}
          <div className="space-y-2 border-t border-dark-700/80 pt-4">
            <label className="text-xs font-semibold uppercase tracking-wider text-gray-400">
              Or Join Existing Room
            </label>
            <form onSubmit={handleJoinRoom} className="flex gap-2">
              <input
                type="text"
                placeholder="Enter room code (e.g. ab3k9z)"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value)}
                className="flex-1 rounded-xl border border-dark-600 bg-dark-800 px-4 py-2 text-xs text-white placeholder-gray-500 focus:border-indigo-500 focus:outline-none font-mono"
              />
              <button
                type="submit"
                disabled={!joinCode.trim()}
                className="rounded-xl border border-dark-600 bg-dark-750 px-4 py-2 text-xs font-medium text-white hover:bg-dark-700 disabled:opacity-40 transition"
              >
                Join
              </button>
            </form>
          </div>

          {/* Recent Rooms */}
          {recentRooms.length > 0 && (
            <div className="space-y-2 border-t border-dark-700/80 pt-3">
              <span className="text-[11px] font-semibold text-gray-400 uppercase tracking-wider">
                Recent Rooms
              </span>
              <div className="flex flex-wrap gap-2">
                {recentRooms.map((room) => (
                  <button
                    key={room}
                    onClick={() => router.push(`/room/${room}`)}
                    className="rounded-lg border border-dark-700 bg-dark-800 px-2.5 py-1 text-xs font-mono text-indigo-300 hover:border-indigo-500/50 hover:bg-dark-750 transition"
                  >
                    #{room}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Feature Pills */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-4 text-xs text-gray-400">
          <div className="flex flex-col items-center gap-1 rounded-2xl border border-dark-800 bg-dark-850/50 p-3">
            <Zap className="h-4 w-4 text-amber-400" />
            <span className="font-semibold text-gray-200">Live Multi-Cursor</span>
            <span className="text-[10px] text-gray-500">CRDT sync via Yjs</span>
          </div>

          <div className="flex flex-col items-center gap-1 rounded-2xl border border-dark-800 bg-dark-850/50 p-3">
            <Bot className="h-4 w-4 text-indigo-400" />
            <span className="font-semibold text-gray-200">Side-by-Side</span>
            <span className="text-[10px] text-gray-500">Compare 2 models live</span>
          </div>

          <div className="flex flex-col items-center gap-1 rounded-2xl border border-dark-800 bg-dark-850/50 p-3">
            <EyeOff className="h-4 w-4 text-amber-400" />
            <span className="font-semibold text-gray-200">Whisper Mode</span>
            <span className="text-[10px] text-gray-500">Hidden from LLM</span>
          </div>

          <div className="flex flex-col items-center gap-1 rounded-2xl border border-dark-800 bg-dark-850/50 p-3">
            <GitBranch className="h-4 w-4 text-emerald-400" />
            <span className="font-semibold text-gray-200">Tree Branching</span>
            <span className="text-[10px] text-gray-500">Fork without losing past</span>
          </div>
        </div>
      </div>
    </main>
  );
}
