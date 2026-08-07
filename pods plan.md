# ⏳ Ephemeral Pods (The God Plan)

## 📖 Vision
A highly modular, blazing-fast web chat application built around time-boxed "sprints." Users can chat, video call, and run arbitrary extensions (polls, tools, snippets) inside ephemeral pods. Once a pod's Time-To-Live (TTL) expires, the hot data is extracted, compounded into meaningful logs for forensics, and instantly wiped from the active database. 

Native feel. Absolute privacy. Built for quick collaboration.

## 🏗️ Architecture & Stack
*   **Frontend:** HTMX (Server-driven UI) + minimal vanilla JS for WebRTC.
*   **Backend:** High-performance, modular backend (e.g., Rust/Axum or Go/Fiber) to handle concurrent WebSocket connections and HTML rendering.
*   **Hot Database:** SQLite (Optimized for fast, localized reads/writes).
*   **Real-time Protocols:** WebSockets (HTMX `hx-ext="ws"` for UI state) + WebRTC (P2P video/audio).
*   **Cold Storage:** JSON/CSV/Parquet exports stored securely after compounding.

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
- [ ] Implement the WebSocket upgrade handler on the backend.
- [ ] Create an in-memory pub/sub registry to track active WebSocket connections per pod.
- [ ] Configure the HTMX client to connect to the pod's WebSocket `ws://...`.
- [ ] Build the message broadcast loop: When a user sends a message, save it to SQLite, render the HTML message bubble, and push that HTML down the socket to all users in the pod.

### Phase 3: The Extensibility Framework ("Run Anything")
**Goal:** Allow new features (polls, code runners, etc.) to be dropped in seamlessly.
- [ ] Define an `Extension` interface/trait on the backend.
- [ ] Implement a command parser (e.g., `/poll "What should we build?" "Option A" "Option B"`).
- [ ] Create a modular routing system where recognized commands trigger specific backend functions that return specialized HTML blocks.
- [ ] Broadcast these custom HTML blocks through the same WebSocket pipeline.

### Phase 4: Peer-to-Peer Media (WebRTC)
**Goal:** Enable heavy video/audio without routing it through the server.
- [ ] Build a lightweight Signaling Server on top of the existing WebSocket connection (handling `offer`, `answer`, and `ice-candidate` payloads).
- [ ] Write the frontend vanilla JS module to interface with the browser's `RTCPeerConnection` API.
- [ ] Add the UI controls to the HTMX template (Join Video, Mute, Camera Off).

### Phase 5: The Sunset Protocol (Compounding & Nuke)
**Goal:** Automate the end-of-life cycle for expired pods.
- [ ] Set up a background worker/cron job that polls SQLite for expired pods (`expires_at_ttl < NOW()`).
- [ ] **The Lock:** When a pod expires, terminate all active WebSockets and freeze the UI.
- [ ] **The Compounder:** Extract all messages and extension data. Pass it through a summarization pipeline (script or local LLM integration) to extract the "meaningful stuff" (action items, decisions, code snippets).
- [ ] **The Export:** Serialize the compounded data into a structured format (JSON/CSV).
- [ ] **The Nuke:** Execute a cascading `DELETE` in SQLite to completely wipe the pod's footprint from the hot database.

### Phase 6: Hardening & Deployment
**Goal:** Prepare for production.
- [ ] Containerize the application using Docker (Backend + SQLite volume + Background Worker).
- [ ] Write integration tests verifying the TTL worker correctly wipes data.
- [ ] Polish the UI/UX (CSS styling, transition animations).