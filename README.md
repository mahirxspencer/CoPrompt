# CoPrompt

A local-first, real-time multiplayer workbench for prompts and LLM answers. Everyone in a room edits one shared prompt together, sees each other's cursors, and watches model output stream in — with human-only whisper threads that never reach the model.

Everything runs on your machine: one Next.js app and one WebSocket server backed by JSON files on disk. The only external service is whichever model provider you bring a key for.

## Requirements

- Node.js 18+ (uses global `fetch`)
- npm

## Quick start

```bash
npm install
npm run dev
```

- UI: http://localhost:3000
- Real-time server: http://localhost:3001 (`GET /health` for a status check)

Open the printed URL, name yourself, and create a room. Share `/room/<id>` with a teammate on the same network — the browser builds the WebSocket URL from the current hostname on port 3001, so LAN access works as long as that port is reachable.

Saved rooms are listed on the landing page with their newest saved first. Open one to continue it, or delete it with the trash button. The list comes from the real-time server: `GET /rooms` returns every readable room file with its preview, message count, update time and current participant count, and `DELETE /rooms/<id>` removes the room JSON and its shared prompt document. A delete is refused while someone is in the room or a response is still generating there. Unreadable backups and ambiguous legacy documents are never removed; the response lists them under `kept`, and the page says a recovery backup was left behind.

The room API accepts requests with no `Origin` header (scripts and tests) and browser requests whose origin host matches the server host, on any port. Other browser origins get `403`, so a website cannot list or delete local rooms. The room server also stops only on `POST /shutdown`.

## API keys

Two ways to supply a key, both optional:

1. **In the app** — Settings → API Key. Stored in this browser's `localStorage` only (`coprompt_api_key`), with the provider choice under `coprompt_provider`.
2. **Server-side fallback** — create `.env.local` next to `package.json`:

```bash
# either provider
OPENROUTER_API_KEY=sk-or-...
# or
GOOGLE_AI_API_KEY=AIza...
# GEMINI_API_KEY is accepted as an alias
```

Set `GOOGLE_AI_API_KEY` only if you want Google for everyone who joins; a browser-stored key always wins for that browser.

### Providers

| Provider | Key format | Notes |
| --- | --- | --- |
| OpenRouter | `sk-or-…` | Any catalog model, e.g. `anthropic/claude-3.5-sonnet` |
| Google AI Studio | `AIza…` or `AQ.…` | Calls the OpenAI-compatible endpoint; `google/` is stripped from model IDs |

The Settings modal has an Auto-detect / OpenRouter / Google AI Studio selector. Model IDs are stored in OpenRouter form (`google/gemini-3.1-flash-lite`), so a room created with one provider keeps working if you switch to the other.

### Demo mode

With no key, prompts stream a canned demo response so the multiplayer and UI flows still work. Demo runs are tracked separately in the usage gauge as **not billed** and never count toward cost.

Set `COPROMPT_DEMO_STREAM=false` to disable the demo stream and return an error instead.

## Features

- **Shared prompt editor** — TipTap + Yjs CRDT, live cursors and presence, persisted across restarts.
- **One generation at a time per room** — a room-wide lock shows who is generating and for which model; Clear aborts an in-flight stream.
- **Branching** — every assistant response continues from its prompt node; switch branches, and the LLM context follows the active branch only. Hover a branch chip to delete that side branch back to its fork; it refuses when the branch holds the room head, when someone is viewing it, when the branch has changed since the chip was drawn, or when it is the only branch, and the reason appears as a dismissible notice that clears itself.
- **Turn deletion** — deleting a prompt (or a reply) removes it and everything after it in that branch, along with whispers and margin comments attached to those messages. **Only** removes a single mid-branch message instead, re-attaching what followed it to the message above. Each compare card has the same Delete/Only controls, so one model's response can go while the other stays as a normal reply. The room head always lands on a real surviving branch tip, teammates watching a deleted message follow the new head, and half of a deleted compare pair renders as a normal reply.
- **Compare mode** — send one prompt to two models, stream both side by side, then keep the winner. The room banner names both models, and a room with the same model on both sides runs it once instead of paying twice.
- **Whispers and margin threads** — human-only notes attached to a message. `assembleLlmContext` filters them out server-side, so they never enter a prompt, even by accident.
- **Cost and token accounting** — per-message usage, live spend vs demo, per-model pricing table, interrupted-response detection with a one-click retry (retries regenerate the same node in place).
- **Export** — Markdown (active branch, whispers, comments, usage) or full JSON.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | Server + Next.js together (recommended) |
| `npm run server` | Real-time server only |
| `npm run build` / `npm start` | Production Next.js build and serve (run the server too) |
| `npm test` | Self-contained verification suite (see below) |
| `npm run clean` | Delete test rooms (`test-*`, `tmp-*`) and their temp/corrupt/foreign artifacts and Yjs documents from `data/`, including hashed IDs matched by the id stored in the room file |
| `npm run clean:all` | Delete every room, artifact and Yjs doc |
| `npm run recover:yjs` | List `data/ydocs`, preview one document, or restore a legacy document to a room (`--room <id> --doc <file>`; `--replace` keeps the current one as a backup) |

`npm test` starts its own server on a random port with the provider keys blanked, so every prompt in the suite takes the local demo stream and no test can spend credits. It runs 21 sections (multiplayer/Yjs, whisper isolation, margin threads, branching/compare, demo streaming and pricing, Yjs persistence with collision-free room IDs, corrupt-doc preservation and save-failure reporting, interrupted-stream recovery with atomic room/Yjs saves, corrupt-file preservation and in-room recovery notices, model selectors and clear-during-generation, prompt seeding and export, turn deletion with stale-chip/view-repair rules, fork branch creation plus branch deletion and same-model compare demotion over the socket, a two-client branch-delete refusal that names the viewer, the refusal notice's replacement, auto-dismiss and banner rendering, a real two-client refusal, the Workspace branch-delete control, banner, Dismiss and timeout flowing through the mounted room hook and Workspace, the socket test client rejecting partial-then-error replies, a reloaded client whose replacement socket ignores the superseded connection and survives its close, a socket that leaves no ghost participant behind when it joins a new room, a reconnecting viewer whose branch protection survives both the replacement join and the new socket, and the cleanup script removing hashed test rooms while keeping real rooms and refusing an unforced `clean:all`, plus the Yjs recovery tool listing, inspecting, refusing a protected target and restoring a legacy document with a backup, plus saved-room discovery and safe deletion over HTTP: preview/count/time including a reply-only preview, refusal for a live room, removal of the JSON and shared prompt, a 404 on a repeat delete, a legacy-named room listed and deleted by its stored id, unreadable files skipped and never deleted unverified, a traversal-shaped id leaving files outside `data/` alone, cross-host list/delete/shutdown refusal with same-host other-port access, a canonical room's `.tmp` surviving an unsafe-id delete, a preserved backup kept and reported, and a long hashed id deleted), and deletes the room files it created.

## Data layout

```
data/rooms/<roomId>.json          messages for a canonical lowercase room ID
data/rooms/x_<sha256>.json        messages for any other room ID
data/rooms/<name>.json.corrupt-<timestamp>   preserved unreadable room, if any
data/rooms/<name>.json.foreign-<timestamp>   file belonging to another room, moved aside
data/rooms/<name>.json.tmp        in-flight save, only present during a crash
data/ydocs/coprompt-room-<roomId>.bin   Yjs state: system instructions + shared prompt
data/ydocs/x_<sha256>.bin         Yjs state for any other room ID
data/ydocs/<name>.bin.corrupt-<timestamp>   preserved unreadable Yjs doc, if any
data/ydocs/<name>.bin.replaced-<timestamp>  document replaced by a recovery restore
```

Canonical IDs use lowercase letters, digits, `_` and `-` (up to 64 characters). Room IDs containing anything else are hashed, so `a/b` and `a b` can never share a file. Old sanitized room JSON files are read only when their stored `id` matches the requested room; a genuine legacy room moves to its hashed name on the next save. Legacy Yjs filenames cannot prove ownership and are not read; when one is found and the room's current document is still empty, the room notices it. `npm run recover:yjs -- --list` shows each document with its size and the room its filename names, `--inspect <file>` previews its text, and `--room <roomId> --doc <file> [--replace]` copies it to the file that room loads. A restore refuses an existing document unless `--replace` is given, which keeps the old one as a `.replaced-<timestamp>` backup; the source file is left in place. Stop the server before restoring, because a live room can save its in-memory copy over the restored file.

`npm run clean` deletes a room only when the id stored in its JSON proves it is a `test-*`/`tmp-*` room, and removes that room's Yjs document with it. A file whose id cannot be read, such as a damaged backup, is kept with its Yjs document for `npm run clean:all`, because its owner cannot be proven; while an unreadable hashed room file could own a legacy-named document, that document is kept too. The script reports what it kept.

The landing page reads the same room files through `GET /rooms` and never loads a room into memory. A delete through `DELETE /rooms/<id>` is refused with `409` while a participant is connected or a generation is running, removes only a JSON file whose stored `id` matches, removes that room's current Yjs document with its `.tmp`/`.replaced-*` artifacts, and drops the room from memory so a later join cannot save the old copy back. Preserved `.corrupt-*`/`.foreign-*` room files and ambiguous legacy documents stay for recovery and are reported in the response. The same-origin check applies to the room API; requests from other browser hosts are refused with `403`.

Rooms are created on first join; there is no database. Room JSON and Yjs documents are written to a synced temp file and renamed into place, so a failed save keeps the previous version. If a file cannot be read, or a room file's stored `id` belongs to another room, it is moved to a preserved backup and the room starts fresh; inspect that file or restore it to recover it. When a file cannot even be moved aside, saves for that room are refused so the only copy is never overwritten. Back up or delete the folder to reset.

## Project map

| Path | Contents |
| --- | --- |
| `server/index.ts` | HTTP + WebSocket server, room list/delete endpoints, `/ws` and `/yjs` handlers, message routing |
| `server/roomManager.ts` | In-memory rooms, branch tree, generation lock, message mutation |
| `server/llmStreamer.ts` | Provider routing, streaming, usage, retry, demo stream |
| `server/persistence.ts` | Room JSON load/save, legacy model aliases |
| `server/yjsPersistence.ts` | Debounced Yjs doc persistence to `data/ydocs` |
| `src/lib/branchUtils.ts` | Branch paths, visible messages, LLM context assembly |
| `src/lib/pricing.ts` | Model prices, per-message cost, live/demo totals |
| `src/lib/constants.ts` | Preset models, defaults, model alias remapping |
| `src/components/` | Workspace, sidebar, message list, composer, margin comments |
| `src/hooks/` | Room WebSocket state and Yjs doc/provider setup |

## Limits

- Local only: no accounts or permissions. Anyone with a room URL can join, so treat the ID as the secret.
- In-memory room state plus one process — no horizontal scaling, and no multi-node sync.
- One generation lock per room; the lock is cleared when the stream ends, fails, or is aborted.
- Google's flash models occasionally return `503 high demand`; the streamer retries once automatically, and the Retry button is there if it fails twice.
