# Ephemeral Pods — Deployment

Everything runs on Cloudflare: a Worker, one Durable Object per pod, an R2 bucket for
sunset exports, and static assets. There is no container, no database server, no
background process to supervise.

For working on the code, see [README.md](README.md). For the design rules, see
[CLAUDE.md](CLAUDE.md).

---

## Contents

- [What gets deployed](#what-gets-deployed)
- [Before the first deploy](#before-the-first-deploy)
- [Deploying](#deploying)
- [Verifying a deploy](#verifying-a-deploy)
- [Configuration reference](#configuration-reference)
- [Retention: exports outlive pods](#retention-exports-outlive-pods)
- [Operations](#operations)
- [Rolling back](#rolling-back)
- [Cost and scale](#cost-and-scale)
- [Security posture](#security-posture)
- [Known limits](#known-limits)
- [Deployment checklist](#deployment-checklist)

---

## What gets deployed

| Piece | Binding | Notes |
|---|---|---|
| Worker | — | the router in `src/index.ts`, entry point for everything |
| Durable Object | `POD` | class `PodDO`, SQLite-backed, one instance per pod |
| R2 bucket | `EXPORTS` | `pods-exports` — sunset logs, the only thing that outlives a pod |
| Static assets | — | `public/` — htmx, the ws extension, `rtc.js`, the stylesheet |
| Secret | `ADMIN_TOKEN` | optional; unset means no admin surface exists |

Total upload is about 50 KB, 16 KB gzipped. `npx wrangler deploy --dry-run` prints the
current figure along with the bindings.

---

## Before the first deploy

Do these in order. Steps 1 and 2 interact in a way that produces a genuinely
misleading error if you get them backwards — see the warning under step 2.

### 1. Subscribe to R2

R2 is not on by default, and it is not a toggle. It is a subscription with a
checkout flow, so **the dashboard will ask for a billing address** before it will
let you create a bucket. Cloudflare's own wording is "complete the checkout flow to
add an R2 subscription to your account".

Dashboard → **Storage & databases → R2 → Overview** → complete checkout.

It bills nothing until you pass the free tier, and this app is not built to get
near it — one small JSON per sunset pod, and attachment bytes never leave the DO
(invariant 8):

| Free monthly | What this app spends |
|---|---|
| 10 GB storage | one transcript per sunset pod, no media |
| 1M Class A (writes) | exactly one per sunset |
| 10M Class B (reads) | only when someone opens `/admin` |
| Egress | free, always |

If you would rather not put a card on file at all, the honest alternative is to
drop exports entirely — no R2 binding, no `/admin`, and the pod simply ends at TTL.
That makes "wipes every trace" literal. It is a product decision, not a workaround.

### 2. Authenticate

```bash
npx wrangler login
npx wrangler whoami          # confirm the right account, and read the scope list
```

> **Do this *after* step 1, or redo it.** An OAuth token is scoped at the moment it
> is issued. Log in before subscribing to R2 and the token simply will not carry the
> `r2` scope, and no amount of enabling R2 afterwards will widen it. Every bucket
> command then fails with:
>
> ```
> Please enable R2 through the Cloudflare Dashboard. [code: 10042]
> ```
>
> which is the most misleading error in this whole document, because by then you
> *have* enabled R2 and the dashboard agrees. The account is fine; the token is
> stale. Confirm with `npx wrangler whoami` — if `r2` is missing from the scope list
> while `workers_kv`, `d1` and `queues` are present, that is the tell. The fix is to
> reissue it:
>
> ```bash
> npx wrangler logout && npx wrangler login
> ```
>
> Logging out first matters; it forces a fresh consent screen instead of reusing the
> cached grant.

### 3. Create the R2 bucket

**`wrangler deploy` will not create this for you** — it will deploy a Worker whose
export step fails at the worst possible moment, when a pod is trying to sunset.

```bash
npx wrangler r2 bucket create pods-exports
```

The name must match `r2_buckets[0].bucket_name` in `wrangler.jsonc`.

### 4. Check the plan

Durable Objects with SQLite storage and R2 both have free-tier allowances that change
over time. **Verify current limits against Cloudflare's pricing page before relying on
them.** The working assumption in this repo is a ceiling around 100k requests/day, and
note that *incoming WebSocket messages count against the request budget* — a chatty pod
burns quota faster than page views suggest.

---

## Deploying

Always dry-run first. It validates config and bindings without shipping anything:

```bash
npx wrangler deploy --dry-run
```

Expect to see both bindings listed:

```
env.POD (PodDO)                 Durable Object
env.EXPORTS (pods-exports)      R2 Bucket
```

Then run the full local suite, and deploy:

```bash
npm test
npm run deploy
```

The first deploy applies migration tag `v1`, which creates the `PodDO` SQLite class.
Migrations are cumulative and must never be edited once shipped — add a new tag instead.

### Then set the admin token (optional)

Secrets attach to a Worker, so this comes *after* the first deploy — run it against a
name that does not exist yet and wrangler has to offer to create a placeholder Worker
first, which is an interactive prompt in the middle of a scripted sequence.

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
npx wrangler secret put ADMIN_TOKEN
```

256 bits, base64url — the same shape as a pod ID, and for the same reason. It is the
only thing standing between the internet and every exported transcript. **Store it in a
password manager as you generate it**: once it is a secret Cloudflare will not read it
back to you, only overwrite it.

Between the deploy and this command `/admin` returns 404. That is invariant 9 failing
closed, not a gap to hurry through.

Do not reuse the value from `.dev.vars`. They are separate on purpose, so a leaked
development token means nothing in production.

Leave it unset if you do not want an admin surface at all. `/admin` then returns 404
permanently and gives no indication it exists. That is a supported configuration, not a
broken one.

---

## Verifying a deploy

Automated tests cover the local build; these confirm the deployed one. It takes two
minutes and catches the things only production has.

1. **Create a pod.** Load `/`, name it, choose 15 minutes.
2. **Join.** You should get the alias gate, not the lobby.
3. **Chat.** Open the pod URL in a second browser profile. Messages should appear in
   both, and the presence line should read "joined" once per person, not per tab.
4. **Poll.** `/poll "Deploy ok?" "Yes" "No"`. Vote from both sides. Each voter should
   see a tick against their own choice and neither should see the other's.
5. **Video.** Click *Start video* in both. This is the one that only works in
   production, because `getUserMedia` requires https.
6. **Admin.** Visit `/admin`. Without the token it must show the login page; with a
   wrong token it must reject; with the right one you get the export list.
7. **Sunset.** Wait out a 15-minute pod, or create one and come back. The page should
   replace itself with the ended notice, the pod URL should 404 afterwards, and the
   export should appear in `/admin`.

Step 7 is the one worth actually doing on a fresh environment: it is the only proof
that the R2 binding, the alarm, and the nuke work together in production.

### Verify alarm timing against remote

Miniflare's hibernation and alarm timings differ from production. Before trusting a
lifecycle change:

```bash
npx wrangler dev --remote
```

---

## Configuration reference

`wrangler.jsonc`:

```jsonc
{
  "name": "pods",
  "main": "src/index.ts",
  "compatibility_date": "2026-02-24",
  "assets": { "directory": "public/" },
  "durable_objects": { "bindings": [{ "name": "POD", "class_name": "PodDO" }] },
  "r2_buckets": [{ "binding": "EXPORTS", "bucket_name": "pods-exports" }],
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["PodDO"] }],
  "rules": [{ "type": "Text", "globs": ["**/*.sql"], "fallthrough": true }]
}
```

### The compatibility date is load-bearing

**Never lower `compatibility_date` below `2026-02-24`.** On earlier dates,
`deleteAll()` does *not* cancel a pending alarm, so the alarm survives the nuke and
refires against an empty pod. The handler is idempotent and returns early, so it fails
safe — but the guarantee that a wiped pod stays quiet comes from this date.

### Custom domain

Add a route to `wrangler.jsonc` and redeploy:

```jsonc
"routes": [{ "pattern": "pods.example.com", "custom_domain": true }]
```

https matters beyond the padlock here: `getUserMedia` is unavailable on plain http, so
video silently does not exist on an insecure origin.

---

## Retention: exports outlive pods

This is the most important operational decision, and the deploy does not make it for
you.

A pod wipes itself completely when its TTL fires. The **export does not expire** — by
default `exports/{podId}.json` sits in R2 forever. The product promises that a pod
disappears; it does not automatically promise the same of its log.

Decide deliberately between:

- **Keep exports indefinitely.** Forensics and audit stay possible. Someone with R2
  access, or the admin token, can read any past conversation.
- **Expire them on a schedule.** Configure an R2 object lifecycle rule so exports are
  deleted after N days. This makes ephemerality real end to end.

Set a lifecycle rule in the dashboard (R2 → `pods-exports` → Settings → Object
lifecycle rules), or from the CLI — check the exact flags for your wrangler version:

```bash
npx wrangler r2 bucket lifecycle --help
```

If you keep exports, say so wherever you tell users the pod is gone. The claim and the
storage should agree.

---

## Operations

### Watching live traffic

```bash
npx wrangler tail                       # live logs
npx wrangler tail --status error        # only failures
```

Useful signals: a `POST /pods` with no matching `GET /p/{id}` means pod creation is
failing; repeated 101s from one client means the socket keeps dropping and htmx is
reconnecting.

### Finding and removing an export

The admin UI is the intended route: `/admin`, search by pod name or id, open it, then
*Delete* (soft, moves to `deleted/{podId}.json`) and *Delete permanently* from the bin,
which requires typing the pod id back. Hard delete is irreversible: the pod itself was
wiped when it expired, so the export was the last copy.

To redact rather than remove, open the export and use *Redact* on individual transcript
lines. That rewrites the object in place and preserves the rest.

Direct R2 access, if you need it:

```bash
npx wrangler r2 object get pods-exports/exports/{podId}.json --file export.json
npx wrangler r2 object delete pods-exports/exports/{podId}.json
```

### If an alarm fails

Cloudflare retries failed alarms automatically. The handler is built for it: the pod
row is the "not finished" marker, the export key is deterministic so a retry overwrites
rather than duplicating, and `deleteAll()` runs only after the R2 put resolves. A retry
after a successful nuke finds no pod row and returns immediately.

The practical failure is R2 being unavailable, which delays the wipe rather than
skipping it — the pod stays frozen (expired pods accept no writes) until an export
succeeds. Watch for repeated alarm errors in `wrangler tail`.

### Rotating the admin token

```bash
npx wrangler secret put ADMIN_TOKEN
```

Takes effect on the next request. Existing admin cookies stop working immediately,
because the cookie holds a digest of the old token.

---

## Rolling back

```bash
npx wrangler deployments list
npx wrangler rollback              # or: npx wrangler rollback <version-id>
```

Two cautions specific to this app:

- **Migrations do not roll back.** Once `PodDO` exists as a SQLite class it stays.
  Rolling back Worker code is safe; removing the DO binding is not.
- **In-flight pods carry state.** A pod created before a rollback still holds rows
  written by the newer code. Pods last at most two hours, so waiting out the longest
  TTL is usually simpler than reasoning about compatibility.

---

## Cost and scale

| Driver | Behaviour |
|---|---|
| Idle pods | Hibernation means a quiet pod with open sockets bills essentially nothing |
| WebSocket messages | **Each incoming message counts as a request.** This dominates a busy pod, not page views |
| Duration (GB-s) | Kept survivable by hibernation. Never use `ws.accept()` — it pins the object resident and bills forever |
| Storage | Bounded by TTL: a pod's rows exist for at most two hours before `deleteAll()` |
| R2 | Grows without limit unless you set a lifecycle rule — see [Retention](#retention-exports-outlive-pods) |

The mesh video cap of 6 is a client and UI limit, not a billing one: media is peer to
peer and never touches the Worker.

---

## Security posture

What is in place:

- **Unguessable pod IDs.** 128 bits from `crypto.getRandomValues`, base64url. Pods
  cannot be enumerated — there is no index of them anywhere, by design.
- **Escaping.** All user content reaches HTML through the `html` tagged template in
  `src/html.ts`. No string concatenation into a response body.
- **CSP.** `script-src 'self'` with no `unsafe-inline` and no `unsafe-eval`, plus
  `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'self'`, nosniff, and
  `no-referrer`.
- **Admin fails closed.** No `ADMIN_TOKEN`, no admin surface. The session cookie holds
  a SHA-256 digest rather than the secret, comparisons are constant time, and the
  cookie is `HttpOnly; SameSite=Strict; Secure` on https and scoped to `/admin`.
- **Scoped identity cookies.** `Path=/p/{podId}`, `HttpOnly`, `SameSite=Strict`, with a
  `Max-Age` that retires with the pod. Nothing links a person across pods.
- **Media is peer to peer.** The Worker relays SDP and ICE without parsing them and
  never sees a frame.

What an operator can see: the exports in R2, and nothing else. Live pods are not
enumerable and there is no cross-pod table to query. That is a deliberate constraint —
see invariant 7 in CLAUDE.md before adding anything that would change it.

Third parties: none at runtime. htmx is vendored rather than loaded from a CDN. The one
external contact is the STUN server (`stun.cloudflare.com`) during a video call, which
learns participants' IP addresses — inherent to WebRTC.

---

## Known limits

| Limit | Detail |
|---|---|
| No TURN | STUN only. Symmetric NATs and some corporate networks will fail to connect. Adding TURN means relaying media through a server, which conflicts with "the server never sees media" unless it is a third party you trust |
| Mesh caps at 6 | Full mesh; every peer encodes for every other. The server stamps `data-full` and the UI says so |
| No email or account recovery | There are no accounts. Lose the pod URL and the pod is unreachable, permanently and by design |
| Exports never expire by default | See [Retention](#retention-exports-outlive-pods) |
| Alarm retry path unexercised | Structurally sound and covered by tests for the re-entry logic, but a genuine R2 outage has never been observed |
| Remote lifecycle unverified | Alarm and hibernation timing has been confirmed locally and in tests, not yet against `wrangler dev --remote` |

---

## Deployment checklist

The order matters in two places, both marked. Everything else is safe to shuffle.

```
[ ] Subscribe to R2 in the dashboard        FIRST — checkout, needs a billing address
[ ] npx wrangler login && npx wrangler whoami
[ ]   └─ scope list includes r2? if not: wrangler logout && wrangler login
[ ] npx wrangler r2 bucket create pods-exports
[ ] Decide export retention; set an R2 lifecycle rule if they should expire
[ ] npm test
[ ] npx wrangler deploy --dry-run              (both bindings listed?)
[ ] npm run deploy
[ ] npx wrangler secret put ADMIN_TOKEN     AFTER deploy (or decide to have no admin)
[ ] Walk the seven verification steps above, including a real sunset
[ ] npx wrangler tail for a few minutes under real use
```
