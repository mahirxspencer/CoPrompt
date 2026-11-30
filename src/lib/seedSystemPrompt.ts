import * as Y from 'yjs';

export const SYSTEM_PROMPT_SEED_FLAG = 'systemPromptSeeded';
const META_MAP = 'copromptMeta';

/**
 * Seeds the shared System Instructions once per room.
 *
 * The flag lives in the Yjs doc itself, so a room that has been seeded (or deliberately
 * cleared by a user) never gets the default text back on a later visit. Inserting the
 * paragraph directly as Yjs XML means TipTap binds to it exactly like typed content.
 */
export function seedSystemPrompt(ydoc: Y.Doc, content: string): boolean {
  if (!content.trim()) return false;

  const meta = ydoc.getMap(META_MAP);
  if (meta.get(SYSTEM_PROMPT_SEED_FLAG)) return false;

  const fragment = ydoc.getXmlFragment('systemPrompt');
  let seeded = false;

  ydoc.transact(() => {
    // Mark first so concurrent mounts converge on one seeder.
    meta.set(SYSTEM_PROMPT_SEED_FLAG, true);
    if (fragment.length > 0) return;

    const paragraph = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    text.insert(0, content);
    paragraph.insert(0, [text]);
    fragment.insert(0, [paragraph]);
    seeded = true;
  });

  return seeded;
}
