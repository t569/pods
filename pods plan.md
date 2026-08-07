# ⏳ Ephemeral Pods (The God Plan)

## 📖 Vision
A highly modular, blazing-fast web chat application built around time-boxed "sprints." Users can chat, video call, and run arbitrary extensions (polls, tools, snippets) inside ephemeral pods. Once a pod's Time-To-Live (TTL) expires, the hot data is extracted, compounded into meaningful logs for forensics, and instantly wiped from the active database. 

Native feel. Absolute privacy. Built for quick collaboration.

## 🏗️ Architecture & Stack
*   **Frontend:** HTMX (Server-driven UI) + minimal vanilla JS for WebRTC.
*   **Backend:** Cloudflare Workers + TypeScript. **One Durable Object per pod** — the DO is the connection registry, the database, and the TTL timer, all three.
*   **Hot Database:** SQLite inside the DO (`ctx.storage.sql`) — a separate database per pod, so isolation is structural rather than a `WHERE pod_id = ?`.
*   **Real-time Protocols:** WebSockets via the hibernation API (HTMX `hx-ext="ws"` for UI state) + WebRTC (P2P video/audio, DO relays SDP/ICE only).
*   **Cold Storage:** R2, one JSON object per sunset pod at `exports/{podId}.json`.

---

## 🗺️ Step-by-Step Implementation Plan

### Phase 1: The Core Engine (Foundation)
**Goal:** Establish the server, database schema, and static HTMX rendering.
- [x] Initialize the backend project structure with strict modular boundaries.
- [x] Set up the SQLite database and connection pool. — DO storage; no pool, one DB per pod.
- [x] Design the Hot Schema:
  - `pods` (id, name, created_at, expires_at_ttl) — single row, one DO per pod
  - `users` (id, alias)
  - `messages` (id, pod_id, user_id, content, type, timestamp) — no `pod_id`, the DO *is* the pod
- [x] Create the base HTMX layouts (Pod creation screen, Pod lobby). — layouts only; `hx-` wiring is Phase 2.
- [x] Write DB endpoints to create a pod and render the initial pod UI.

### Phase 2: The Hot Path (WebSockets & Chat)
**Goal:** Enable real-time messaging using HTMX WebSockets without heavy frontend state.
- [x] Implement the WebSocket upgrade handler using `ctx.acceptWebSocket()` + the `webSocketMessage`/`Close`/`Error` handlers. **Not** `ws.accept()` — that pins the DO resident and bills forever.
- [x] ~~In-memory pub/sub registry~~ — `ctx.getWebSockets()` *is* the registry. Per-socket state (user id, alias) lives in `ws.serializeAttachment()`, because hibernation erases class fields.
- [x] Configure the HTMX client to connect to the pod's WebSocket `ws://...`. — htmx + the `ws` extension are vendored into `public/`, no CDN.
- [x] Build the message broadcast loop: save to SQLite, render the HTML bubble, push the fragment (with `hx-swap-oob`) to every socket. Each `send()` in its own try/catch — one dead peer must not abort the broadcast.

### Phase 3: The Extensibility Framework ("Run Anything")
**Goal:** Allow new features (polls, code runners, etc.) to be dropped in seamlessly.
- [x] ~~Define an `Extension` interface/trait~~ — deferred until there are two extensions to share it. One implementation is not an interface.
- [x] Implement a command parser (e.g., `/poll "What should we build?" "Option A" "Option B"`). Handle unbalanced quotes, unknown commands, zero options, absurd option counts. An unparseable command is a private error to the sender, never a broadcast.
- [x] Dispatch recognized commands to functions returning specialized HTML blocks — a `switch` until it hurts.
- [x] Broadcast these custom HTML blocks through the same WebSocket pipeline. — a poll occupies a message slot, so it keeps its place in the transcript and in the export.

### Phase 4: Peer-to-Peer Media (WebRTC)
**Goal:** Enable heavy video/audio without routing it through the server.
- [x] Relay `offer` / `answer` / `ice-candidate` over the existing WebSocket. Verify sender *and* target are both connected to **this** DO before relaying — a peer supplies the target ID. — the relay stamps the real sender, so `from` cannot be claimed, and the payload is never parsed.
- [x] Write the frontend vanilla JS module to interface with the browser's `RTCPeerConnection` API. — shares htmx's socket through `htmx:wsOpen` / `htmx:wsBeforeMessage` instead of opening a second one.
- [x] Add the UI controls to the HTMX template (Join Video, Mute, Camera Off), and cap the mesh at ~6 peers with a visible message rather than melting laptops.
- [x] **Verified in a browser.** `npm run test:video` drives two Chrome contexts with a fake camera: they negotiate, carry real frames, and tear down on leave. It also covers the htmx paths no wire test can reach — the composer, and vote buttons that arrived by OOB swap.

### Phase 5: The Sunset Protocol (Compounding & Nuke)
**Goal:** Automate the end-of-life cycle for expired pods.
- [x] ~~Background worker polling for expired pods~~ — `ctx.storage.setAlarm(expiresAt)`, armed at creation, fires once. No polling, no cron, no cross-pod table to scan.
- [x] **The Lock:** ~~Write the frozen flag to storage~~ — frozen *is* expired. Every write path already checks `expires_at`, so there is no second flag to keep in sync, and the alarm closes the sockets before it exports.
- [x] **The Compounder:** Extract all messages and extension data into the log. **No summariser.** The export is the transcript, the participants and the poll results — facts. Guessing "action items" out of chat with keyword heuristics is a bug farm; a real summary needs a model, and that is a privacy decision, not a coding one.
- [x] **The Export:** `put` the JSON to R2 at the deterministic key `exports/{podId}.json`, awaited and confirmed. A retried alarm overwrites instead of duplicating.
- [x] **The Nuke:** `ctx.storage.deleteAll()` — only after the export resolves, never in parallel. No table list to maintain, and it wipes the DB itself. The empty schema is put back afterwards, because the object is still warm and its constructor will not run again.

### Phase 6: Hardening & Deployment
**Goal:** Prepare for production.
- [x] ~~Docker~~ — `wrangler deploy`. No container, no volume, no worker process to supervise. Config validated with `--dry-run`.
- [x] Harden: CSP with a plain `script-src 'self'`, nosniff, no-referrer, `frame-ancestors 'none'`, and an admin surface that fails closed when `ADMIN_TOKEN` is unset.
- [x] **Admin over sunset exports** (`/admin`): search, rename, redact a transcript line, soft delete to a bin, restore, and hard delete behind a typed confirmation. Exports only — see invariant 7 in CLAUDE.md for why there is no cross-pod or per-user admin.
- [x] Write integration tests verifying the alarm exports then wipes, using `@cloudflare/vitest-pool-workers` (real alarms and hibernation).
- [ ] Verify lifecycle behaviour against `wrangler dev --remote` before trusting local timings, and create the `pods-exports` R2 bucket — `wrangler deploy` will not create it for you.
- [x] Polish the UI/UX (CSS styling, transition animations) — with a `prefers-reduced-motion` opt-out.