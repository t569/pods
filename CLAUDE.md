# Ephemeral Pods

Time-boxed chat "pods". Users chat, video call, and run extensions inside a pod.
When the pod's TTL expires: freeze it, compound the contents into a log, export,
then wipe every trace.

The product promise is **absolute privacy**. Every design decision defers to that.

## Stack

- **Runtime:** Cloudflare Workers, TypeScript. Deployed with `wrangler`.
- **The pod is a Durable Object.** One DO instance per pod — it is the connection
  registry, the database, and the TTL timer, all three.
- **Hot DB:** SQLite-backed DO storage (`ctx.storage.sql`), private to that pod.
- **Frontend:** HTMX (`hx-ext="ws"`) server-driven UI. Vanilla JS only for WebRTC.
- **Cold storage:** R2 bucket, one object per sunset pod.
- **Static assets:** Workers Static Assets from `public/`.

### Why the DO shape matters

One DO per pod is not an implementation detail, it's the whole design:

| Concern | Mechanism |
|---|---|
| Connection registry | `ctx.getWebSockets()` — no map, no mutex |
| Per-pod isolation | Separate SQLite database per object |
| TTL trigger | `ctx.storage.setAlarm(expiresAt)` — fires once, no polling |
| The nuke | `ctx.storage.deleteAll()` — no table list to maintain |
| Idle cost | WebSocket hibernation — a quiet pod bills nothing |

Do not reintroduce what the platform provides. No polling worker, no connection
map, no cross-pod tables.

## Layout

```
src/index.ts       Worker router: create pod, join pod, WS upgrade, attachments → DO
src/pod.ts         PodDO — WS handlers, attachments, moderation, alarm, sunset pipeline
src/html.ts        html`` tagged template, auto-escaping
src/views.ts       HTML fragments (message bubble, lobby, poll)
src/ext.ts         wire parser: chat, /poll, votes, signalling, typing, moderation
src/admin.ts       admin over R2 exports — routes and its own views
schema.sql         DO SQLite schema
public/            htmx.min.js, ws.min.js, rtc.js, style.css
wrangler.jsonc
```

Commands: `npx wrangler dev`, `npx wrangler deploy`, `npx vitest`. Working on the code
is documented in `README.md`; shipping it in `DEPLOYMENT.md`.

`npm run test:wire` is the socket protocol at the wire level (raw WebSockets, no
browser); `npm run test:video` is the browser half: two Chrome contexts with a fake camera,
covering WebRTC and the htmx paths a wire-level test cannot reach (the composer,
and vote buttons that arrived by OOB swap). It needs `wrangler dev` already running
and drives the installed Chrome, so it downloads no browser. Anything touching
`rtc.js`, a template's swap target, or a `ws-send` element should run it.

`wrangler dev` runs local Miniflare. Hibernation and alarm timing differ from
production — verify anything lifecycle-related with `wrangler dev --remote`.

## How we work

**Cover the cases before writing the code, not after.** For every non-trivial
feature, write this list first and then write code that handles each line:

1. **Inputs** — what can arrive? empty, oversized, malformed, hostile, duplicate.
2. **Failure modes** — R2 put fails, socket dead, peer gone, alarm retries, DO evicted.
3. **Lifecycle** — what happens if this runs *while the pod is sunsetting*? What
   survives hibernation and what doesn't?
4. **Invariants** — what must be true after this returns, always?

Then pick the smallest implementation that satisfies all four. A case you
consciously decline gets a `// ponytail:` comment naming the ceiling, not silence.

Every branch, parser, and lifecycle path leaves one runnable check behind. The suite
runs inside workerd via `@cloudflare/vitest-pool-workers`, so alarms, storage and R2
are the real things — `test/sunset.test.ts` drives the whole sunset and then asserts
the pod is gone.

## Invariants (never violate)

1. **No pod data outlives its nuke.** The R2 `put` is awaited and confirmed
   *before* `deleteAll()` is called. Never the reverse, never in parallel.
2. **The alarm handler is idempotent.** Cloudflare retries failed alarms. Export
   to a deterministic key (`exports/{podId}.json`) so a retry overwrites instead
   of duplicating, and make each stage safe to re-enter.
3. **Pod IDs are unguessable.** 128-bit `crypto.getRandomValues`, base64url, then
   `idFromName(podId)`. The DO ID is only as secret as the string it derives from.
4. **User content never reaches HTML unescaped.** Everything interpolates through
   the `html\`\`` tag in `src/html.ts`. No string concatenation, no `+`, no raw
   `${}` into a Response body. Applies to messages, aliases, poll options, and
   anything an extension emits. This is the one place laziness is banned outright.
5. **A frozen pod accepts no writes.** Check state inside the handler after every
   `await`, not once at entry — see "await gaps" below.
6. **The server never sees media.** WebRTC is P2P; the DO relays SDP/ICE only.
7. **Pod admin is not `/admin`.** The first person to join runs their pod — remove
   someone, promote someone, lock it to admins only. That is group moderation, pod-local,
   and it never leaves the DO. `/admin` is the separate R2 surface below and gains nothing
   from it.
8. **Attachments live and die inside the pod.** Bytes go in the DO's own SQLite, so
   `deleteAll()` takes them; the export names the file and never carries it. A claimed
   content type is only believed off the allowlist in `src/ext.ts` — everything else is
   served as an octet-stream download, never rendered.
9. **Admin reaches exports, never live pods.** `/admin` is a view onto R2 and nothing
   else. There is no cross-pod registry and no global user — `idFromName` means pods
   cannot be enumerated, and identity is a per-pod cookie over a per-pod random id.
   Soft delete exists for exports only, because an export is already a kept record; a
   live pod's data is promised gone the moment its TTL fires, and marking it "deleted"
   while keeping it would be the exact lie this product exists not to tell.
   Unset `ADMIN_TOKEN` means the admin routes 404 — it fails closed.

## Known sharp edges

**Hibernation erases in-memory state.** This is the number one DO bug. When the
pod hibernates, class fields are gone — the object is reconstructed on wake. Any
per-socket data (user ID, alias) lives in `ws.serializeAttachment()`, and any
per-pod data lives in storage. If you write `this.users = ...` and read it after
an idle period, it will be empty in production and fine in `wrangler dev`.

**Use the hibernation API, not the plain one.** `ctx.acceptWebSocket(ws)` plus
`webSocketMessage` / `webSocketClose` / `webSocketError` handlers. Calling
`ws.accept()` instead keeps the DO resident and billing forever — it silently
costs money rather than failing.

**`deleteAll()` and the alarm.** Deleting storage only cancels a pending alarm on
compatibility date `2026-02-24` or later. On an older date the alarm survives the
nuke and refires against an empty pod. Keep the compat date current and pinned in
`wrangler.jsonc`.

**Await gaps.** A DO is single-threaded, but every `await` is a yield point —
another request can interleave. The sunset pipeline awaits R2. So a message can
still arrive mid-sunset. Set the frozen flag in storage *before* the first await,
and have the message path check it after its own awaits.

**Free-plan request accounting.** Incoming WebSocket messages count against the
DO request budget, not just HTTP requests — a chatty pod burns quota faster than
page views suggest. Hibernation is what keeps duration (GB-s) survivable. Verify
current limits against Cloudflare's pricing page before assuming headroom; treat
100k req/day as the working ceiling.

**One `wrangler dev` at a time.** Two share the same `.wrangler` state, deadlock on
`SQLITE_BUSY: database is locked`, and the second quietly binds 8788 instead — so the
browser tests hit a stale server and fail somewhere unrelated, usually in WebRTC. If a
run fails oddly, check the port in the ready line before suspecting the diff.

**Schema changes do not reach a live pod.** The constructor runs `CREATE TABLE IF NOT
EXISTS` on every wake, so a pod created before a column existed keeps the old table and
fails on the first query that names it. Pods are ephemeral, so the fix is to wait out the
longest TTL rather than to own a migration runner.

**Command parser.** `/poll "Q" "A" "B"` — handle unbalanced quotes, unknown
commands, zero options, absurd option counts. An unparseable command is a private
error back to the sender, never a broadcast.

**Signaling trust.** A peer supplies a target ID in its offer. Verify sender and
target are both connected to *this* DO before relaying. Mesh WebRTC degrades past
~6 peers; cap it and say so in the UI rather than melting laptops.

**HTMX fragments.** The WS pushes HTML, not JSON. Every broadcast is a fragment
with an explicit `hx-swap-oob` target. Changing a template's outer element or ID
silently breaks the swap — templates and their swap targets change together.

**Dead sockets.** `getWebSockets()` can hand back a socket whose peer is gone.
Wrap every `send()` in a try/catch and drop the socket on throw. One dead peer
must not abort a broadcast to the rest of the pod.

## Phases

Follow `pods plan.md`, adjusted for the DO model — Phase 5's "background worker
polling SQLite" is now a single alarm, and Phase 6's Docker step is `wrangler
deploy`. Current: Phase 6. Before the first deploy: `npx wrangler r2 bucket create
pods-exports` and `npx wrangler secret put ADMIN_TOKEN` — deploy creates neither. For
local admin work put `ADMIN_TOKEN=...` in `.dev.vars` (gitignored).

**No `hx-on::` attributes.** htmx compiles those with `new Function`, which would force
`'unsafe-eval'` into the CSP in `src/index.ts`. Client behaviour goes in `public/rtc.js`
as a real listener. `npm run test:video` fails the moment something reintroduces one.

Don't build ahead of the current phase — no extension interface before there are
two extensions, no config for values that have never changed.
