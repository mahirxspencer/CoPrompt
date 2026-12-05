'use client';

import React from 'react';

interface NoticeBannerProps {
  notice: string | null;
  onDismiss?: () => void;
}

/** The last refused action (e.g. a branch delete that raced with a teammate). */
export function NoticeBanner({ notice, onDismiss }: NoticeBannerProps) {
  if (!notice) return null;

  return (
    <div
      role="status"
      className="flex items-center justify-between gap-3 border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-xs text-amber-200"
    >
      <span>{notice}</span>
      {onDismiss && (
        <button
          onClick={onDismiss}
          className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-semibold text-amber-300/80 hover:bg-amber-500/15 hover:text-amber-100 transition"
        >
          Dismiss
        </button>
      )}
    </div>
  );
}
