'use client';

import React, { forwardRef, useEffect, useImperativeHandle } from 'react';
import { useEditor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import Placeholder from '@tiptap/extension-placeholder';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';
import { Participant } from '@/types/room';
import { seedSystemPrompt } from '@/lib/seedSystemPrompt';

export interface TipTapEditorHandle {
  getText: () => string;
  clearContent: () => void;
  focus: () => void;
  insertText: (text: string) => void;
}

interface TipTapEditorProps {
  ydoc: Y.Doc | null;
  provider: WebsocketProvider | null;
  fieldName: string; // 'systemPrompt' | 'composer'
  placeholder?: string;
  participant: Participant | null;
  className?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onTextChange?: (text: string) => void;
  initialContent?: string;
}

export const TipTapEditor = forwardRef<TipTapEditorHandle, TipTapEditorProps>(
  function TipTapEditor(
    {
      ydoc,
      provider,
      fieldName,
      placeholder = 'Type here...',
      participant,
      className = '',
      onKeyDown,
      onTextChange,
      initialContent = '',
    },
    ref
  ) {
    const editor = useEditor(
      {
        immediatelyRender: false,
        onUpdate({ editor }) {
          onTextChange?.(editor.getText());
        },
        extensions: [
          StarterKit.configure({
            undoRedo: false, // Undo history must be disabled when using Yjs Collaboration
          }),
          Placeholder.configure({
            placeholder,
          }),
          ...(ydoc
            ? [
                Collaboration.configure({
                  document: ydoc,
                  field: fieldName,
                }),
              ]
            : []),
          ...(provider && participant
            ? [
                CollaborationCaret.configure({
                  provider,
                  user: {
                    name: participant.name,
                    color: participant.color,
                  },
                }),
              ]
            : []),
        ],
        editorProps: {
          attributes: {
            class: 'focus:outline-none w-full text-sm leading-relaxed text-gray-200',
          },
        },
      },
      [ydoc, provider, fieldName, participant?.name, participant?.color]
    );

    // Seed the shared system instructions once per room, after the first sync so we
    // do not overwrite a doc that already has text on the server.
    useEffect(() => {
      if (!ydoc || fieldName !== 'systemPrompt' || !initialContent) return;

      const run = () => seedSystemPrompt(ydoc, initialContent);

      if (!provider || provider.synced) {
        run();
        return;
      }

      const onSync = () => run();
      provider.on('sync', onSync);
      return () => provider.off('sync', onSync);
    }, [ydoc, provider, fieldName, initialContent]);

    useImperativeHandle(
      ref,
      () => ({
        getText: () => editor?.getText() || '',
        clearContent: () => editor?.commands.setContent(''),
        focus: () => editor?.commands.focus(),
        insertText: (text: string) => {
          if (!editor) return;
          const paragraphs = text.split('\n').map((line) => ({
            type: 'paragraph',
            content: line.trim() ? [{ type: 'text', text: line }] : [],
          }));
          editor.chain().focus().insertContent(paragraphs).run();
        },
      }),
      [editor]
    );

    return (
      <div
        className={`relative ${className}`}
        onKeyDown={onKeyDown}
      >
        <EditorContent editor={editor} className="h-full" />
      </div>
    );
  }
);
