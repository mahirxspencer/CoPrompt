'use client';

import React, { useMemo, useRef, useState } from 'react';
import {
  Sliders,
  Bot,
  Columns2,
  ChevronLeft,
  ChevronRight,
  RotateCcw,
  Sparkles,
  Info,
  BookOpen,
  Plus,
  Coins
} from 'lucide-react';
import { RoomConfig, Participant, MessageNode, ApiProviderChoice, LlmProvider } from '@/types/room';
import { PRESET_MODELS, DEFAULT_SYSTEM_PROMPT, getModelSelectOptions } from '@/lib/constants';
import { PROMPT_PRESETS, SYSTEM_PRESETS, PromptPreset } from '@/lib/presets';
import { isModelCompatibleWithProvider, providerLabel, resolveKeyProvider } from '@/lib/providers';
import { useModelCatalogCheck, CatalogStatus } from '@/hooks/useModelCatalogCheck';
import { TipTapEditor, TipTapEditorHandle } from './TipTapEditor';
import { UsageGauge } from './UsageGauge';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

interface SidebarProps {
  config: RoomConfig;
  onUpdateConfig: (partial: Partial<RoomConfig>) => void;
  ydoc: Y.Doc | null;
  provider: WebsocketProvider | null;
  participant: Participant | null;
  onSystemPromptChange?: (text: string) => void;
  onInsertPrompt: (text: string) => void;
  messages: MessageNode[];
  hasApiKey?: boolean;
  apiKey?: string;
  apiProvider?: ApiProviderChoice;
}

function ModelOptionList({ current, provider }: { current: string; provider: LlmProvider | null }) {
  return (
    <>
      {getModelSelectOptions(current).map((m) => {
        const compatible = !provider || isModelCompatibleWithProvider(m.id, provider);
        const label = m.provider === 'Custom' ? m.name : `${m.name} (${m.provider})`;
        return (
          <option key={m.id} value={m.id} disabled={!compatible}>
            {label}
            {compatible ? '' : ' — needs OpenRouter'}
          </option>
        );
      })}
    </>
  );
}

function CatalogHint({ status, provider }: { status: CatalogStatus; provider: LlmProvider | null }) {
  if (!provider || status === 'idle' || status === 'found') return null;
  if (status === 'checking') {
    return (
      <p className="text-[11px] leading-tight text-gray-500">
        Checking the {providerLabel(provider)} catalog…
      </p>
    );
  }
  if (status === 'missing') {
    return (
      <p className="text-[11px] leading-tight text-amber-400/90">
        Not in the {providerLabel(provider)} catalog — double-check this ID.
      </p>
    );
  }
  return (
    <p className="text-[11px] leading-tight text-gray-500">
      Couldn&apos;t verify this ID against the catalog.
    </p>
  );
}

export function Sidebar({
  config,
  onUpdateConfig,
  ydoc,
  provider,
  participant,
  onSystemPromptChange,
  onInsertPrompt,
  messages,
  hasApiKey = false,
  apiKey = '',
  apiProvider = 'auto',
}: SidebarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [customModelA, setCustomModelA] = useState('');
  const [customModelB, setCustomModelB] = useState('');
  const [showCustomA, setShowCustomA] = useState(false);
  const [showCustomB, setShowCustomB] = useState(false);
  const [presetGroup, setPresetGroup] = useState<'prompt' | 'system'>('prompt');
  const systemEditorRef = useRef<TipTapEditorHandle>(null);

  const keyProvider = useMemo(() => resolveKeyProvider(apiKey, apiProvider), [apiKey, apiProvider]);
  const modelAIsPreset = PRESET_MODELS.some((m) => m.id === config.modelA);
  const modelBIsPreset = PRESET_MODELS.some((m) => m.id === config.modelB);
  const catalogA = useModelCatalogCheck(config.modelA, apiKey, keyProvider, !modelAIsPreset);
  const catalogB = useModelCatalogCheck(config.modelB, apiKey, keyProvider, !modelBIsPreset);

  const activePresets = presetGroup === 'prompt' ? PROMPT_PRESETS : SYSTEM_PRESETS;

  const applyPreset = (preset: PromptPreset) => {
    if (preset.group === 'system') {
      systemEditorRef.current?.insertText(preset.text);
    } else {
      onInsertPrompt(preset.text);
    }
  };

  return (
    <aside
      className={`relative flex flex-col border-r border-dark-750 bg-dark-900 transition-all duration-300 z-20 ${
        collapsed ? 'w-12' : 'w-80 lg:w-88'
      }`}
    >
      {/* Collapse Toggle Button */}
      <button
        onClick={() => setCollapsed(!collapsed)}
        className="absolute -right-3 top-4 z-30 flex h-6 w-6 items-center justify-center rounded-full border border-dark-700 bg-dark-800 text-gray-400 hover:bg-dark-700 hover:text-white shadow-md transition"
        title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      >
        {collapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronLeft className="h-3.5 w-3.5" />}
      </button>

      {collapsed ? (
        <div className="flex flex-col items-center py-5 space-y-6 text-gray-500">
          <Bot className="h-5 w-5 text-indigo-400" />
          <Columns2 className="h-5 w-5" />
          <Sliders className="h-5 w-5" />
          <BookOpen className="h-5 w-5" />
          <Coins className="h-5 w-5 text-amber-400/80" />
        </div>
      ) : (
        <div className="flex flex-col h-full overflow-y-auto p-4 space-y-6">
          {/* Header */}
          <div className="flex items-center gap-2 border-b border-dark-800 pb-3">
            <Sliders className="h-4 w-4 text-indigo-400" />
            <h3 className="text-xs font-bold uppercase tracking-wider text-gray-300">
              Shared Context & Models
            </h3>
          </div>

          {/* Collaborative System Instructions */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-300">
                <Sparkles className="h-3.5 w-3.5 text-indigo-400" />
                <span>System Instructions</span>
              </label>
              <span className="text-[10px] text-gray-500 font-mono">Live Yjs</span>
            </div>

            <div className="rounded-xl border border-dark-700 bg-dark-850 p-2.5 focus-within:border-indigo-500/50 transition">
              <div className="min-h-[100px] max-h-[180px] overflow-y-auto text-xs">
                <TipTapEditor
                  ref={systemEditorRef}
                  ydoc={ydoc}
                  provider={provider}
                  fieldName="systemPrompt"
                  placeholder="Enter shared system instructions..."
                  participant={participant}
                  initialContent={DEFAULT_SYSTEM_PROMPT}
                  onTextChange={onSystemPromptChange}
                />
              </div>
            </div>
            <p className="text-[11px] text-gray-400 leading-tight">
              Collaboratively edited by all users. Sent as the system role for all model calls.
            </p>
          </div>

          {/* Model A Selector */}
          <div className="space-y-2 border-t border-dark-800 pt-4">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-gray-300 flex items-center gap-1.5">
                <Bot className="h-3.5 w-3.5 text-indigo-400" />
                <span>Model A (Primary)</span>
              </label>
              <button
                onClick={() => setShowCustomA(!showCustomA)}
                className="text-[11px] text-indigo-400 hover:text-indigo-300"
              >
                {showCustomA ? 'Presets' : 'Custom'}
              </button>
            </div>

            {showCustomA ? (
              <>
              <input
                type="text"
                placeholder="e.g. meta-llama/llama-3.3-70b-instruct"
                value={customModelA || config.modelA}
                onChange={(e) => {
                  setCustomModelA(e.target.value);
                  onUpdateConfig({ modelA: e.target.value });
                }}
                className="w-full rounded-lg border border-dark-700 bg-dark-850 px-3 py-2 text-xs text-gray-200 placeholder-gray-500 focus:border-indigo-500 focus:outline-none font-mono"
              />
              {keyProvider && !isModelCompatibleWithProvider(config.modelA, keyProvider) ? (
                <p className="text-[11px] leading-tight text-amber-400/90">
                  {providerLabel(keyProvider)} keys can only call Gemini models.
                </p>
              ) : (
                <CatalogHint status={catalogA} provider={keyProvider} />
              )}
              </>
            ) : (
              <select
                value={config.modelA}
                onChange={(e) => onUpdateConfig({ modelA: e.target.value })}
                className="w-full rounded-lg border border-dark-700 bg-dark-850 px-3 py-2 text-xs text-gray-200 focus:border-indigo-500 focus:outline-none"
              >
                <ModelOptionList current={config.modelA} provider={keyProvider} />
              </select>
            )}

            {keyProvider && !isModelCompatibleWithProvider(config.modelA, keyProvider) && (
              <p className="text-[11px] leading-tight text-amber-400/90">
                {providerLabel(keyProvider)} keys can only call Gemini models — pick a Gemini
                preset or add an OpenRouter key.
              </p>
            )}

            {!hasApiKey && (
              <p className="text-[11px] leading-tight text-amber-400/90">
                Demo responses — add a key in Settings for live models.
              </p>
            )}
          </div>

          {/* Compare Mode Toggle */}
          <div className="space-y-3 border-t border-dark-800 pt-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Columns2 className="h-4 w-4 text-violet-400" />
                <span className="text-xs font-semibold text-gray-300">Compare Mode</span>
              </div>
              <label className="relative inline-flex items-center cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.compareMode}
                  onChange={(e) => onUpdateConfig({ compareMode: e.target.checked })}
                  className="sr-only peer"
                />
                <div className="w-9 h-5 bg-dark-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-indigo-600"></div>
              </label>
            </div>

            {config.compareMode && (
              <div className="space-y-2 rounded-xl border border-indigo-500/20 bg-indigo-500/5 p-3 animate-in fade-in duration-200">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-indigo-300">Model B</span>
                  <button
                    onClick={() => setShowCustomB(!showCustomB)}
                    className="text-[11px] text-indigo-400 hover:text-indigo-300"
                  >
                    {showCustomB ? 'Presets' : 'Custom'}
                  </button>
                </div>

                {showCustomB ? (
                  <>
                  <input
                    type="text"
                    placeholder="e.g. anthropic/claude-sonnet-4.5"
                    value={customModelB || config.modelB}
                    onChange={(e) => {
                      setCustomModelB(e.target.value);
                      onUpdateConfig({ modelB: e.target.value });
                    }}
                    className="w-full rounded-lg border border-dark-700 bg-dark-850 px-3 py-2 text-xs text-gray-200 placeholder-gray-500 focus:border-indigo-500 focus:outline-none font-mono"
                  />
                  {keyProvider && !isModelCompatibleWithProvider(config.modelB, keyProvider) ? (
                    <p className="text-[11px] leading-tight text-amber-400/90">
                      {providerLabel(keyProvider)} keys can only call Gemini models.
                    </p>
                  ) : (
                    <CatalogHint status={catalogB} provider={keyProvider} />
                  )}
                  </>
                ) : (
                  <select
                    value={config.modelB}
                    onChange={(e) => onUpdateConfig({ modelB: e.target.value })}
                    className="w-full rounded-lg border border-dark-700 bg-dark-850 px-3 py-2 text-xs text-gray-200 focus:border-indigo-500 focus:outline-none"
                  >
                    <ModelOptionList current={config.modelB} provider={keyProvider} />
                  </select>
                )}
                {keyProvider && !isModelCompatibleWithProvider(config.modelB, keyProvider) && (
                  <p className="text-[11px] leading-tight text-amber-400/90">
                    {providerLabel(keyProvider)} keys can only call Gemini models — pick a Gemini
                    preset or add an OpenRouter key.
                  </p>
                )}
                <p className="text-[11px] text-gray-400">
                  Streams both Model A & Model B in parallel side-by-side upon Run.
                </p>
              </div>
            )}
          </div>

          {/* Temperature Slider */}
          <div className="space-y-2 border-t border-dark-800 pt-4">
            <div className="flex items-center justify-between">
              <label className="text-xs font-semibold text-gray-300 flex items-center gap-1">
                <span>Temperature</span>
                <Info className="h-3 w-3 text-gray-500" />
              </label>
              <span className="font-mono text-xs text-indigo-400 font-bold">
                {config.temperature.toFixed(2)}
              </span>
            </div>
            <input
              type="range"
              min="0.0"
              max="1.5"
              step="0.05"
              value={config.temperature}
              onChange={(e) => onUpdateConfig({ temperature: parseFloat(e.target.value) })}
              className="w-full h-1.5 bg-dark-700 rounded-lg appearance-none cursor-pointer accent-indigo-500"
            />
            <div className="flex justify-between text-[10px] text-gray-500 font-mono">
              <span>0.0 (Precise)</span>
              <span>0.7</span>
              <span>1.5 (Creative)</span>
            </div>
          </div>

          {/* Presets Library */}
          <div className="space-y-2 border-t border-dark-800 pt-4">
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-1.5 text-xs font-semibold text-gray-300">
                <BookOpen className="h-3.5 w-3.5 text-indigo-400" />
                <span>Presets</span>
              </label>
              <div className="flex items-center gap-0.5 rounded-lg border border-dark-700 bg-dark-850 p-0.5">
                <button
                  type="button"
                  onClick={() => setPresetGroup('prompt')}
                  className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition ${
                    presetGroup === 'prompt'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-400 hover:text-white'
                  }`}
                >
                  Prompts
                </button>
                <button
                  type="button"
                  onClick={() => setPresetGroup('system')}
                  className={`rounded-md px-2 py-0.5 text-[10px] font-semibold transition ${
                    presetGroup === 'system'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-400 hover:text-white'
                  }`}
                >
                  System
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              {activePresets.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => applyPreset(preset)}
                  className="group w-full rounded-lg border border-dark-750 bg-dark-850 px-2.5 py-2 text-left transition hover:border-indigo-500/40 hover:bg-dark-800"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-gray-200 group-hover:text-white">
                      {preset.label}
                    </span>
                    <Plus className="h-3 w-3 shrink-0 text-gray-500 group-hover:text-indigo-400" />
                  </span>
                  <span className="mt-0.5 block text-[11px] leading-tight text-gray-500">
                    {preset.description}
                  </span>
                </button>
              ))}
            </div>

            <p className="text-[11px] leading-tight text-gray-400">
              {presetGroup === 'prompt'
                ? 'Inserts into the shared composer so everyone can edit before running.'
                : 'Appends to the shared System Instructions for all model calls.'}
            </p>
          </div>

          {/* Usage & Cost Gauge */}
          <div className="border-t border-dark-800 pt-4">
            <UsageGauge messages={messages} />
          </div>
        </div>
      )}
    </aside>
  );
}
