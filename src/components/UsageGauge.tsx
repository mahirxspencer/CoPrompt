'use client';

import React from 'react';
import { Coins, ArrowDownLeft, ArrowUpRight, FlaskConical } from 'lucide-react';
import { MessageNode } from '@/types/room';
import { formatTokens, formatUsd, summarizeUsage } from '@/lib/pricing';

interface UsageGaugeProps {
  messages: MessageNode[];
}

export function UsageGauge({ messages }: UsageGaugeProps) {
  const summary = summarizeUsage(messages);
  const hasData = summary.models.length > 0;

  return (
    <div className="space-y-2 rounded-xl border border-dark-750 bg-dark-850 p-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <Coins className="h-3.5 w-3.5 text-amber-400" />
          <span className="text-xs font-semibold text-gray-300">Usage &amp; Cost</span>
        </div>
        <span className="rounded border border-dark-700 bg-dark-800 px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-gray-500">
          approx
        </span>
      </div>

      <div className="flex items-baseline justify-between">
        <span className="font-mono text-lg font-bold text-white">{formatUsd(summary.costUsd)}</span>
        <span className="font-mono text-[11px] text-gray-500">
          {summary.calls} live {summary.calls === 1 ? 'call' : 'calls'}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
        <div className="flex items-center gap-1 rounded-md border border-dark-750 bg-dark-800 px-2 py-1 text-gray-400">
          <ArrowDownLeft className="h-3 w-3 text-indigo-400" />
          <span>{formatTokens(summary.promptTokens)} in</span>
        </div>
        <div className="flex items-center gap-1 rounded-md border border-dark-750 bg-dark-800 px-2 py-1 text-gray-400">
          <ArrowUpRight className="h-3 w-3 text-emerald-400" />
          <span>{formatTokens(summary.completionTokens)} out</span>
        </div>
      </div>

      {summary.demoCalls > 0 && (
        <div className="flex items-start gap-1.5 rounded-md border border-amber-500/20 bg-amber-500/5 px-2 py-1.5 text-[10px] leading-tight text-amber-300/90">
          <FlaskConical className="mt-0.5 h-3 w-3 shrink-0" />
          <span>
            {summary.demoCalls} demo {summary.demoCalls === 1 ? 'run' : 'runs'} ·{' '}
            {formatTokens(summary.demoTokens)} tok · ~{formatUsd(summary.demoCostUsd)} — not billed
          </span>
        </div>
      )}

      {hasData ? (
        <div className="space-y-2 pt-1">
          {summary.models.map((model) => {
            const shareSource = summary.costUsd || summary.demoCostUsd;
            const share =
              shareSource && (model.costUsd !== null || model.demoCostUsd !== null)
                ? ((model.costUsd ?? 0) + (model.demoCostUsd ?? 0)) / shareSource
                : (model.totalTokens + model.demoTokens) /
                  Math.max(1, summary.totalTokens + summary.demoTokens);

            return (
              <div key={model.modelId || model.label} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px]">
                  <span className="truncate font-medium text-gray-300" title={model.modelId || model.label}>
                    {model.label}
                  </span>
                  <span className="shrink-0 font-mono text-gray-400">{formatUsd(model.costUsd)}</span>
                </div>
                <div className="h-1 overflow-hidden rounded-full bg-dark-700">
                  <div
                    className="h-1 rounded-full bg-indigo-500"
                    style={{ width: `${Math.max(4, Math.min(100, share * 100))}%` }}
                  />
                </div>
                <div className="flex items-center justify-between font-mono text-[10px] text-gray-500">
                  <span>
                    {model.calls} {model.calls === 1 ? 'call' : 'calls'}
                    {model.demoCalls > 0 ? ` · ${model.demoCalls} demo` : ''}
                  </span>
                  <span>{formatTokens(model.totalTokens + model.demoTokens)} tok</span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="text-[11px] leading-tight text-gray-500">
          Run a prompt to start tracking tokens and estimated spend.
        </p>
      )}

      {summary.hasUnpricedModels && (
        <p className="text-[10px] leading-tight text-amber-400/80">
          Custom model pricing unknown — tokens are tracked, cost is not.
        </p>
      )}

      <p className="text-[10px] leading-tight text-gray-600">
        Approximate list prices (USD per 1M tokens). Demo runs are shown separately and never billed.
      </p>
    </div>
  );
}
