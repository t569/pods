# Ephemeral Pods — Development

Time-boxed chat "pods". People chat, video call, and run extensions inside a pod.
When the TTL expires the pod freezes, compounds itself into a log, exports it, and
wipes every trace.

The product promise is **absolute privacy**. Every design decision defers to it, and
several things that look like missing features are that promise being kept.

For deploying, see [DEPLOYMENT.md](DEPLOYMENT.md). For the design rules that must not
be broken, see [CLAUDE.md](CLAUDE.md) — this file is about working on the code.

---

## Contents

- [The one idea](#the-one-idea)
- [Requirements](#requirements)
- [Getting started](#getting-started)
- [Layout](#layout)
- [How a pod works](#how-a-pod-works)
- [The wire protocol](#the-wire-protocol)
- [Data model](#data-model)
- [Limits](#limits)
- [Testing](#testing)
- [Local maintenance](#local-maintenance)
- [Working on it](#working-on-it)
- [Adding things](#adding-things)
- [Shipping changes](#shipping-changes)
- [Troubleshooting](#troubleshooting)

---

## The one idea

**One Durable Object per pod.** That single decision replaces most of the machinery a
chat app usually needs:

| Concern | What we would normally build | What we use |
|---|---|---|
| Connection registry | a map plus a mutex | `ctx.getWebSockets()` |
| Per-pod isolation | `WHERE pod_id = ?` on every query | a separate SQLite database per object |
| TTL trigger | a cron worker polling for expiries | `ctx.storage.setAlarm(expiresAt)` |
| The nuke | cascading `DELETE`s across tables | `ctx.storage.deleteAll()` |
| Idle cost | keeping a process warm | WebSocket hibernation — a quiet pod bills nothing |

Do not reintroduce what the platform provides. No polling worker, no connection map,
no cross-pod tables.

**There is no list of pods anywhere.** Pod IDs are 128 random bits, and the object is
addressed by `idFromName(podId)`. If you do not have the URL, the pod is unreachable —
including to us. This is why `/admin` governs exported logs and nothing else.

---

## Requirements

| | |
|---|---|
| Node | 22+ (developed on 22.16) |
| npm | 10+ |
| Chrome | any recent version — `npm run test:video` drives the installed browser rather than downloading one |

No Cloudflare account is needed for local development. `wrangler dev` runs everything —
Durable Objects, SQLite, R2 — locally in Miniflare.

---

## Getting started

```bash
npm install
npm run dev            # http://127.0.0.1:8787
```

Open the URL, name a pod, pick a lifetime, and you are in. Open the pod URL in a
second browser profile (or a private window) to be a second person — identity is a
per-pod cookie, so two tabs in the same profile are the same person.

### Local admin

The admin surface fails closed: with no `ADMIN_TOKEN` set, `/admin` returns 404 and
gives no hint it exists. To work on it locally, create `.dev.vars` (gitignored):

```
ADMIN_TOKEN=whatever-you-like-locally
```

Restart `wrangler dev`, then visit `/admin`. Exports only appear once a pod has
actually sunset — see [Local maintenance](#local-maintenance) for how to force one
without waiting 15 minutes.

---

## Layout

```
src/index.ts       Worker router, security headers, pod creation
src/pod.ts         PodDO — the whole lifecycle: sockets, alarm, sunset
src/admin.ts       Admin over R2 exports: routes and its own views
src/ext.ts         Wire parser: chat, /poll, votes, signalling
src/html.ts        The html`` tagged template. All escaping happens here
src/views.ts       HTML fragments: layout, lobby, bubbles, poll cards, roster
src/sql.d.ts       Lets TypeScript import schema.sql as a string
schema.sql         The DO's SQLite schema
public/            htmx.min.js, ws.min.js, rtc.js, style.css
test/              see Testing
wrangler.jsonc     Bindings, compatibility date, asset directory
vitest.config.ts   Runs the suite inside workerd
```

`public/htmx.min.js` and `public/ws.min.js` are vendored copies of the npm packages,
committed deliberately: no CDN, so no third party sees who is loading a pod page. If
you bump the versions in `package.json`, copy the new `dist` files across too.

---

## How a pod works

```
POST /pods                    router mints a 128-bit id, calls PodDO.init()
  → 303 /p/{podId}            init inserts the pod row and arms the alarm

GET /p/{podId}                no cookie yet → the join page (pick an alias)
POST /p/{podId}/join          mints a per-pod identity, sets a scoped cookie
  → 303 /p/{podId}            with a cookie → the lobby, history rendered server-side

GET /p/{podId}  (Upgrade)     no cookie → 401. With one → a hibernatable socket
                              the DO sends #me, then a #peers roster to everyone

... chat, polls, video ...

alarm fires at expires_at     close the sockets, export to R2, then deleteAll()
```

### Identity

A person is a random UUID plus an alias, stored in that pod's `users` table, and
remembered by a cookie scoped to `Path=/p/{podId}`. So:

- Nothing links you across two pods. There is no account.
- A reconnect after hibernation is the *same* person, because identity lives in the
  cookie rather than in the socket.
- Each **socket** additionally gets a random `peer` id, held in
  `ws.serializeAttachment()`. Two tabs are two peers — correct for a video mesh — but
  one person, so presence lines do not fire twice.

### Freezing

There is no `frozen` flag. **Frozen is expired**: every write path already checks
`expires_at`, so there is no second piece of state to keep in sync. The alarm closes
the sockets before it exports, and expiry has already passed by the time it runs.

---

## The wire protocol

One WebSocket carries everything. Server → client is normally **HTML fragments**, each
with an explicit `hx-swap-oob` target; WebRTC signalling is the one exception and is
JSON, which `rtc.js` intercepts before htmx can try to swap it.

### Client → server

| Frame | Sent by | Meaning |
|---|---|---|
| `{"message": "…", "HEADERS": {…}}` | htmx `ws-send` on `#composer` | chat, or a `/poll` command |
| `{"poll": 3, "vote": 1}` | htmx `hx-vals` on a poll button | cast or change a vote |
| `{"signal": "offer"\|"answer"\|"ice"\|"bye", "to": "<peerId>", "payload": "<json>"}` | `rtc.js` | WebRTC handshake |

Anything unparseable is dropped in silence. Anything a *person* got wrong comes back
as a private error to that sender alone, and is never broadcast.

### Server → client

| Fragment | Target | When |
|---|---|---|
| `<ul id="messages" hx-swap-oob="beforeend">` | append | a chat line, system line, or new poll |
| `<li class="msg poll" id="poll-N" hx-swap-oob="true">` | replace | a vote lands; rendered per recipient so each sees their own choice |
| `<p id="pod-error" hx-swap-oob="true">` | replace | private error to one sender |
| `<span id="me" data-peer="…" hx-swap-oob="true">` | replace | once, on connect |
| `<ul id="peers" data-full="…" hx-swap-oob="true">` | replace | on any join or leave; everyone *else*, so nobody filters themselves |
| `<main id="pod" hx-swap-oob="true">` | replace | the sunset notice, just before the socket closes |
| `{"signal": …, "from": "<peerId>", "payload": "<json>"}` | — | relayed handshake; JSON, not HTML |

The relay stamps `from` itself, so a peer cannot claim to be someone else, and the
payload is never parsed — the server must not learn what peers say to each other.

**Templates and their swap targets change together.** Renaming an element or its `id`
in `views.ts` silently breaks the swap: nothing errors, the update just stops arriving.

---

## Data model

`schema.sql`, one database per pod. Because the DO *is* the pod, no table carries a
`pod_id`.

| Table | Notes |
|---|---|
| `pod` | exactly one row, at rowid 1 |
| `users` | per-pod id and alias; rows outlive the socket so the transcript can name people |
| `messages` | `type` is `chat`, `system` (joined/left), or `poll` — where `content` is the poll's id |
| `polls` | `options` is a JSON array; the index is the vote value |
| `votes` | primary key `(poll_id, user_id)`, so changing your mind is an upsert, not a second ballot |

`CREATE TABLE IF NOT EXISTS` runs in the constructor on every wake, which is free. Note
that it does **not** migrate: adding a column to an existing table needs real thought,
though in practice pods live at most two hours, so a deploy only has to survive
in-flight pods.

---

## Limits

All in `src/ext.ts` unless noted.

| Limit | Value | Why |
|---|---|---|
| `MAX_MESSAGE` | 2000 chars | |
| `MAX_ALIAS` | 24 chars | |
| `MAX_NAME` | 64 chars | pod name |
| `MAX_OPTIONS` | 6 | per poll |
| `MAX_OPTION` | 80 chars | per option label |
| `MAX_PEERS` | 6 | mesh WebRTC degrades past a handful; the server stamps `data-full` and the UI says so |
| `MAX_SIGNAL` | 16 KB | an SDP offer is a few KB; more is not a browser talking |
| `HISTORY` | 200 (`src/pod.ts`) | lines rendered on join |
| TTL choices | 15 / 30 / 60 / 90 / 120 min (`src/index.ts`) | |

---

## Testing

Four suites. The first needs nothing; the other two need a dev server running.

```bash
npm test               # 26 tests, inside workerd — no server needed
npm run test:wire      # raw WebSockets against wrangler dev
npm run test:video     # two real Chrome tabs against wrangler dev
```

| Suite | Runs in | Covers |
|---|---|---|
| `test/html.test.ts` | workerd | escaping, including the boolean-attribute trap |
| `test/parse.test.ts` | workerd | every wire frame shape, hostile and malformed |
| `test/sunset.test.ts` | workerd | the alarm: arming, freezing, export contents, the nuke, a retried alarm |
| `test/admin.test.ts` | workerd | auth, search, redaction, soft delete, restore, hard delete, path traversal |
| `test/wire.mjs` | Node + `wrangler dev` | the socket protocol: broadcast vs private, presence, signalling relay, roster |
| `test/video.browser.mjs` | Chrome + `wrangler dev` | real `RTCPeerConnection` media, htmx swaps, poll buttons, CSP |

The vitest suite runs **inside workerd** via `@cloudflare/vitest-pool-workers`, so
alarms, DO storage and R2 are the real implementations rather than mocks. That is why
`test/sunset.test.ts` can drive an entire pod lifecycle and then assert the pod is gone.

To run the two server-backed suites:

```bash
npm run dev            # terminal 1
npm run test:wire      # terminal 2
npm run test:video
```

Point them elsewhere with `POD_URL=http://127.0.0.1:9999 npm run test:wire`.

### What the browser suite is for

Some things simply cannot be checked at the wire level, and each has already caught a
real bug:

- **Media actually flows.** It asserts `videoWidth > 0` on the remote tile, not merely
  that a connection opened.
- **OOB-swapped content is still live.** A poll card that arrives by swap must have
  clickable buttons — htmx has to rewire them.
- **No page errors.** CSP violations surface as console errors, which is how the
  `unsafe-eval` problem below was found.

---

## Local maintenance

### Resetting local state

Miniflare keeps Durable Object SQLite and the local R2 bucket under `.wrangler/`
(gitignored). To start from nothing:

```bash
rm -rf .wrangler        # PowerShell: Remove-Item -Recurse -Force .wrangler
```

Do this after changing `schema.sql`, since `CREATE TABLE IF NOT EXISTS` will not alter
a table that already exists locally.

### Watching a pod

```bash
npx wrangler dev        # logs every request, including WebSocket upgrades
```

`wrangler dev` also exposes a local explorer API it prints at startup, which can list
Durable Object namespaces and R2 buckets, and run read-only SQL over captured request
traces.

### Forcing a sunset without waiting

The shortest TTL in the UI is 15 minutes. To watch the whole pipeline immediately,
write a test instead of waiting — `test/sunset.test.ts` does exactly this, and
`runDurableObjectAlarm(stub)` fires the alarm on demand:

```bash
npx vitest run test/sunset.test.ts
```

### Inspecting exports locally

Sunset a pod in a test, then read the local bucket through the admin UI at `/admin`
with `ADMIN_TOKEN` set in `.dev.vars`. The export key is always
`exports/{podId}.json`, and a soft-deleted one moves to `deleted/{podId}.json`.

### Updating vendored htmx

```bash
npm i -D htmx.org@latest htmx-ext-ws@latest
cp node_modules/htmx.org/dist/htmx.min.js public/htmx.min.js
cp node_modules/htmx-ext-ws/dist/ws.min.js public/ws.min.js
npm run test:video      # the only suite that would notice a breaking change
```

---

## Working on it

### Cover the cases before writing the code

For anything non-trivial, write this list first, then write code that answers each line:

1. **Inputs** — empty, oversized, malformed, hostile, duplicate.
2. **Failure modes** — R2 put fails, socket dead, peer gone, alarm retries, DO evicted.
3. **Lifecycle** — what if this runs *while the pod is sunsetting*? What survives
   hibernation?
4. **Invariants** — what must be true after this returns, always?

A case you consciously decline gets a `// ponytail:` comment naming the ceiling, rather
than silence.

### The traps that actually bite

**Hibernation erases in-memory state.** Class fields are gone when a pod wakes. Per-socket
data belongs in `ws.serializeAttachment()`, per-pod data in storage. `this.users = …`
will work perfectly in `wrangler dev` and be empty in production.

**Use the hibernation API.** `ctx.acceptWebSocket()` with `webSocketMessage` /
`webSocketClose` / `webSocketError`. Calling `ws.accept()` instead keeps the object
resident and billing forever — it costs money rather than failing.

**Await gaps.** A DO is single-threaded, but every `await` is a yield point where
another request can interleave. Re-check pod state *after* each await, not once at
entry. `sql.exec` is synchronous, which is why the message path is safe today — add an
`await` to it and that stops being true.

**The `html` tag renders `false` as nothing.** Deliberate, so a `cond &&` guard emits
nothing rather than the word "false". It also means `aria-pressed="${a === b}"` silently
emits `aria-pressed=""`. Spell booleans out: `${a === b ? "true" : "false"}`.

**No `hx-on::` attributes.** htmx compiles them with `new Function`, which would force
`'unsafe-eval'` into the CSP in `src/index.ts`. Put client behaviour in `public/rtc.js`
as a real listener. `npm run test:video` fails the moment one reappears.

**Dead sockets.** `getWebSockets()` can return a socket whose peer is gone. Every
`send()` is wrapped, so one dead peer cannot abort a broadcast to everyone else.

**Miniflare timings lie.** Hibernation and alarm behaviour differ from production.
Confirm anything lifecycle-related with `wrangler dev --remote`.

### The invariants

These are in [CLAUDE.md](CLAUDE.md) in full. The short version: user content never
reaches HTML unescaped; the R2 put is awaited and confirmed *before* `deleteAll()`;
the alarm handler is idempotent; pod IDs are unguessable; a frozen pod accepts no
writes; the server never sees media; admin reaches exports, never live pods.

---

## Adding things

### A new command

`/poll` is the only one, so there is deliberately no `Extension` interface — one
implementation is not an interface. To add a second:

1. Parse it in `parseCommand` in `src/ext.ts`, and return a new variant of `Parsed`.
2. Add its cases to `test/parse.test.ts`: unknown, empty, unbalanced quotes, absurd
   sizes, duplicates.
3. Handle the variant in `webSocketMessage` in `src/pod.ts`.
4. Render it in `src/views.ts`. If it has state, it needs a table in `schema.sql` and a
   slot in `messages` (`type`) so it keeps its place in the transcript **and** in the
   export.
5. Add it to `compound()` in `src/pod.ts`, or it will be missing from every export.

When there are two, *then* extract the shared shape.

### A new fragment

Give it a stable `id`, an explicit `hx-swap-oob`, and render it from `src/views.ts`.
If it is personal to the recipient (like a vote), send it per socket rather than
broadcasting one shared string — `castVote` shows the pattern.

---

## Shipping changes

[DEPLOYMENT.md](DEPLOYMENT.md) is the operator's manual — the one-time setup, the
verification walk, rollback, cost, security posture. This section is the developer's
half: the loop you actually run, and what the thing on the other end of it is.

### Two remotes, and they are not wired together

| Remote | Command | What it moves |
|---|---|---|
| GitHub | `git push` | the source. Ships nothing to users |
| Cloudflare | `npm run deploy` | the running system. Reads no git state whatsoever |

Worth stating plainly, because it fails quietly in both directions. `wrangler deploy`
uploads your **working tree** — uncommitted edits go live, and a deploy from a dirty
branch produces a running version that no commit describes. Meanwhile `git push`
changes nothing for anyone using a pod. Commit first, deploy second, and every live
version has a commit that explains it.

### The loop

This is the routine loop, and it assumes the account is already set up. The *first*
deploy has prerequisites `wrangler deploy` will not do for you — an R2 subscription
before anything else, and a login that happens after it — in
[Before the first deploy](DEPLOYMENT.md#before-the-first-deploy).

```bash
git switch -c some-change              # never work on main
                                       # ...write the cases list, then the code...
npx vitest                             # the workerd suite: alarms, storage, R2 are real
npm run test:wire                      # if you touched the socket protocol
npm run test:video                     # if you touched rtc.js, a swap target, or ws-send
npx wrangler deploy --dry-run          # both bindings listed?
git switch main && git merge some-change
git push
npm run deploy
```

Then walk [Verifying a deploy](DEPLOYMENT.md#verifying-a-deploy) — it ends in a real
sunset, which is the only way to prove the pipeline that matters still works. Watch it
land with `npx wrangler tail`.

Two things the local suite cannot tell you, both from [the traps](#the-traps-that-actually-bite):
hibernation timing and alarm timing. `wrangler dev` is Miniflare and approximates both.
Anything lifecycle-shaped gets checked against
[`wrangler dev --remote`](DEPLOYMENT.md#verify-alarm-timing-against-remote) before it ships.

### How the remote system works

One Worker script, deployed to every Cloudflare location at once. A request lands at
whichever is nearest and runs `fetch` in `src/index.ts` there.

The pod is the part that is not global. `idFromName(podId)` maps a pod ID to exactly
one Durable Object instance, and that instance lives in **one** location — chosen near
whoever created it, then fixed. Every socket in that pod, its SQLite database, and its
alarm all live inside that single object, which is why the code needs no connection
map and no locks. Distance from that location is the latency a distant participant
feels; there is no replica to route them to, and there should not be, because a
replica would be a second copy of a conversation promised to exist once.

| In production | Versus `wrangler dev` |
|---|---|
| A quiet pod hibernates — class fields are erased, the object is reconstructed on wake | Rarely hibernates, so in-memory state survives and hides the bug |
| The alarm fires from Cloudflare's scheduler, and retries on failure | Approximate timing, retries not exercised |
| Exports go to the real `pods-exports` R2 bucket | A local bucket under `.wrangler/` |
| `ADMIN_TOKEN` is a Worker secret, set once and surviving every deploy | Read from `.dev.vars` |

Each deploy creates a new immutable version, so
[rollback](DEPLOYMENT.md#rolling-back) is a version ID rather than a rebuild. Two
caveats live there and both are permanent: migrations do not roll back, and a pod
created under the old code still holds its rows.

### What a deploy does to a pod that is already running

Nothing, and this is the useful property. Pods last at most two hours, so almost every
compatibility question answers itself by waiting. In particular a schema change never
reaches a live pod — the constructor runs `CREATE TABLE IF NOT EXISTS` on wake, which
will not alter a table that already exists, so a pod created before a column existed
fails on the first query naming it. That is why this repo owns no migration runner:
deploy the change, let the longest TTL expire, and the problem is gone on its own.

### Routine maintenance

None of this is urgent, which is exactly why it needs writing down.

| When | Do | Where |
|---|---|---|
| Cloudflare ships a new compat date | Bump it in `wrangler.jsonc`, deploy, re-verify a sunset | [Compat date](DEPLOYMENT.md#the-compatibility-date-is-load-bearing) — `>= 2026-02-24` or `deleteAll()` stops cancelling the alarm |
| htmx releases | Re-vendor both files, run `npm run test:video` | [Updating vendored htmx](#updating-vendored-htmx) |
| Someone leaves the project | Rotate the admin token | [Rotating the admin token](DEPLOYMENT.md#rotating-the-admin-token) |
| Exports accumulate | Decide retention, set an R2 lifecycle rule | [Retention](DEPLOYMENT.md#retention-exports-outlive-pods) — exports never expire on their own |
| Periodically | `npx wrangler tail` under real use; check the DO request budget | [Cost and scale](DEPLOYMENT.md#cost-and-scale) — WebSocket messages count against it, not just page views |

The one that bites is the compat date, because nothing fails loudly when it drifts —
the alarm simply survives the nuke and refires against an empty pod.

---

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| Fragments stop arriving after an edit | a template's outer element or `id` changed but its `hx-swap-oob` target did not |
| Works in `wrangler dev`, empty in production | in-memory state that hibernation erased — move it to `serializeAttachment()` or storage |
| `no such table: pod` | storage was deleted while the object stayed warm; the constructor only runs on a cold start |
| Video button says no devices | `getUserMedia` needs https or localhost; on plain http the browser hides it entirely |
| Video connects locally, not between networks | STUN only, no TURN — symmetric NATs will not traverse. See DEPLOYMENT.md |
| `/admin` 404s | `ADMIN_TOKEN` is unset. That is the intended failure mode |
| `r2 bucket create` says to enable R2, but R2 *is* enabled | the OAuth token predates the R2 subscription and carries no `r2` scope. `npx wrangler whoami` to confirm, then `wrangler logout && wrangler login`. See [DEPLOYMENT.md](DEPLOYMENT.md#2-authenticate) |
| Console shows a CSP error | something needs `unsafe-inline`/`unsafe-eval` — usually a reintroduced `hx-on::` |
| Test flakes on a fixed sleep | Miniflare is uneven under load; poll for the condition like `waitFor` in `test/wire.mjs` |
