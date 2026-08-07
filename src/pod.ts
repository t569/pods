import { DurableObject } from "cloudflare:workers";
import schema from "../schema.sql";
import {
  cleanAlias,
  cleanFilename,
  MAX_FILE,
  MAX_PEERS,
  parseIncoming,
  safeMime,
  type AdminAction,
  type Signal,
} from "./ext";
import { page, type Html } from "./html";
import {
  append,
  bubble,
  errorFragment,
  joinPage,
  lobby,
  meFragment,
  memberList,
  peerList,
  pollCard,
  pollUpdate,
  removedNotice,
  sunsetNotice,
  typingNote,
  type Member,
  type Message,
  type PollView,
} from "./views";

export interface Env {
  POD: DurableObjectNamespace<PodDO>;
  EXPORTS: R2Bucket;
  /** Unset means there is no admin surface at all. Set it with `wrangler secret put`. */
  ADMIN_TOKEN?: string;
}

export type Pod = {
  id: string;
  name: string;
  created_at: number;
  expires_at: number;
  /** Group setting: only admins may send. */
  locked: number;
};

/** Who you are in this pod, from the cookie. Admin is per pod and nothing else —
 *  it is the person who opened the pod, not a user of the product. */
type Person = { id: string; alias: string; is_admin: number };

/** Per-socket identity. Class fields die on hibernation; this lives in the socket.
 *  `peer` is per *socket*, not per person: two tabs are two ends of a video mesh. */
type Who = Person & { peer: string };

/** Storage shape. `choices` is who voted for what — a `PollView` is this, seen by
 *  one person. */
type Poll = { id: number; question: string; options: string[]; choices: Map<string, number> };

// ponytail: last 200 on join. A 2h pod can outrun any single page render.
const HISTORY = 200;
const COOKIE = "pod_user";

export class PodDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs on every wake, not just creation. CREATE TABLE IF NOT EXISTS makes that free.
    ctx.storage.sql.exec(schema);
  }

  /** Called once by the router at creation. Idempotent: a pod that already exists is
   *  left alone, so a retried create can never re-arm a live pod's clock. */
  async init(id: string, name: string, ttlMinutes: number): Promise<void> {
    if (this.pod()) return;
    const now = Date.now();
    const expiresAt = now + ttlMinutes * 60_000;
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO pod (rowid, id, name, created_at, expires_at) VALUES (1, ?, ?, ?, ?)",
      id,
      name,
      now,
      expiresAt,
    );
    // The whole TTL mechanism: one alarm, fires once, no polling and nothing to scan.
    await this.ctx.storage.setAlarm(expiresAt);
  }

  async fetch(req: Request): Promise<Response> {
    const pod = this.pod();
    // Unguessable ID, so a miss means "never created" — same answer as "wrong ID".
    if (!pod) return new Response("Pod not found", { status: 404 });
    // ponytail: expiry is checked on read, not enforced by a timer. The alarm that
    // freezes, exports and nukes is Phase 5 — until then an expired pod just stops
    // answering while its rows sit there.
    if (this.expired(pod)) return new Response("Pod expired", { status: 410 });

    const who = this.whoFrom(req);
    const path = new URL(req.url).pathname;

    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      // No identity, no socket. The page they came from would have sent them to /join.
      if (!who) return new Response("Join the pod first", { status: 401 });
      return this.open(who);
    }

    if (path.endsWith("/join") && req.method === "POST") return this.enrol(req, pod);

    const wanted = path.match(/\/a\/(\d+)$/);
    const uploading = path.endsWith("/upload") && req.method === "POST";
    // Anyone with the link can ask for a name. Everything else needs one — and a
    // removed identity stops resolving, so this is also where they land.
    if (!who)
      return uploading || wanted
        ? new Response("Join the pod first", { status: 401 })
        : page(joinPage(pod));

    if (uploading) return this.upload(req, pod, who);
    if (wanted) return this.serve(Number(wanted[1]));

    return page(lobby(pod, who.alias, this.history(who.id, pod.id)));
  }

  /** An attachment goes over HTTP, not the socket: a megabyte through `webSocketMessage`
   *  would spend the pod's request budget and htmx's channel is text-only anyway. */
  private async upload(req: Request, pod: Pod, who: Person): Promise<Response> {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File) || file.size === 0) return new Response("No file", { status: 400 });
    if (file.size > MAX_FILE)
      return new Response(`Too large — ${MAX_FILE / 1000} KB max`, { status: 413 });
    const bytes = await file.arrayBuffer();

    // Two awaits above, so nothing learned before them is still trustworthy: the pod
    // may have sunset, and the sender may have been removed or the pod locked.
    const fresh = this.pod();
    if (!fresh || this.expired(fresh)) return new Response("Pod expired", { status: 410 });
    const me = this.person(who.id);
    if (!me) return new Response("You are not in this pod", { status: 403 });
    if (fresh.locked && !me.is_admin)
      return new Response("Only admins can send right now", { status: 403 });

    const name = cleanFilename(form.get("name") ?? file.name);
    const { mime } = safeMime(file.type);
    const id = this.say(me, "file", name, fresh.id, { mime, size: bytes.byteLength });
    this.ctx.storage.sql.exec(
      "INSERT INTO files (message_id, mime, size, bytes) VALUES (?, ?, ?, ?)",
      id,
      mime,
      bytes.byteLength,
      bytes,
    );
    return new Response(null, { status: 204 });
  }

  /** Behind the same cookie as the chat: `who` was checked before this ran. The type
   *  is one of the handful we recognise, never the one the uploader claimed. */
  private serve(id: number): Response {
    const row = this.ctx.storage.sql
      .exec<{ mime: string; size: number; bytes: ArrayBuffer; content: string }>(
        `SELECT f.mime, f.size, f.bytes, m.content
           FROM files f JOIN messages m ON m.id = f.message_id
          WHERE f.message_id = ?`,
        id,
      )
      .toArray()[0];
    if (!row) return new Response("Not found", { status: 404 });
    const { mime, kind } = safeMime(row.mime);
    return new Response(row.bytes, {
      headers: {
        "content-type": mime,
        // Percent-encoded: a filename is user text and a header is ASCII.
        "content-disposition": `${kind === "doc" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(row.content)}`,
        "cache-control": "private, no-store",
      },
    });
  }

  /** Mint an identity for this pod only. The cookie's Path scopes it to this pod, so
   *  nothing connects the same person across two pods, and Max-Age retires it with the
   *  pod itself. */
  private async enrol(req: Request, pod: Pod): Promise<Response> {
    const alias = cleanAlias((await req.formData()).get("alias"));
    // formData() awaited above — the pod may have expired while we parsed it.
    const fresh = this.pod();
    if (!fresh || this.expired(fresh)) return new Response("Pod expired", { status: 410 });
    if (!alias) return page(joinPage(fresh, "Pick a name first."), { status: 400 });

    const id = crypto.randomUUID();
    // Whoever opens the pod runs it, the way the person who starts a group does.
    const first = this.ctx.storage.sql
      .exec<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE kicked = 0")
      .one().n === 0;
    this.ctx.storage.sql.exec(
      "INSERT INTO users (id, alias, is_admin) VALUES (?, ?, ?)",
      id,
      alias,
      first ? 1 : 0,
    );
    const url = new URL(req.url);
    const secure = url.protocol === "https:" ? "; Secure" : "";
    return new Response(null, {
      status: 303,
      headers: {
        Location: `/p/${pod.id}`,
        "Set-Cookie":
          `${COOKIE}=${id}; Path=/p/${pod.id}; HttpOnly; SameSite=Strict${secure}` +
          `; Max-Age=${Math.ceil((fresh.expires_at - Date.now()) / 1000)}`,
      },
    });
  }

  /** Identity comes from the cookie, not the socket, so a hibernation drop and
   *  reconnect lands on the same person instead of minting a new guest. */
  /** The sunset. Cloudflare retries a failed alarm, so every stage is safe to re-enter:
   *  the pod row is the "not finished" marker, the export key is deterministic so a
   *  retry overwrites instead of duplicating, and the nuke is last. */
  async alarm(): Promise<void> {
    const pod = this.pod();
    if (!pod) return; // a retry after the nuke has nothing left to do

    // Freeze. Expiry is the frozen flag — every write path already checks it and it
    // has passed — and closing the sockets means nothing can arrive mid-export either.
    for (const ws of this.ctx.getWebSockets()) {
      this.send(ws, sunsetNotice(pod));
      try {
        ws.close(1001, "Pod ended");
      } catch {}
    }

    // Invariant #1: the export is awaited and confirmed before anything is deleted.
    // The name rides along as metadata so the admin list can search without reading
    // every object; it is URI-encoded because R2 sends this back as an HTTP header.
    await this.env.EXPORTS.put(`exports/${pod.id}.json`, JSON.stringify(this.compound(pod)), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: { name: encodeURIComponent(pod.name), endedAt: String(Date.now()) },
    });

    // Only now. deleteAll() drops the database and the pending alarm with it.
    await this.ctx.storage.deleteAll();

    // The tables went too, and this object is still warm — the constructor that
    // creates them only runs on a cold start. Put the empty shell back so anyone
    // still holding the URL gets a clean 404 instead of "no such table".
    this.ctx.storage.sql.exec(schema);
  }

  /** Attachments are named in the transcript, never carried into it: an export is a
   *  record someone keeps, and the promise was that the bytes leave with the pod.
   *
   *  ponytail: the log is the transcript, the participants and the poll results —
   *  facts, all of them. Guessing "action items" out of chat with keyword heuristics
   *  would be a bug farm; if this ever needs a real summary it needs a model, not
   *  regexes, and that is a decision with its own privacy argument. */
  private compound(pod: Pod) {
    const sql = this.ctx.storage.sql;
    const polls = sql
      .exec<{ id: number }>("SELECT id FROM polls ORDER BY id")
      .toArray()
      .map(({ id }) => this.viewFor(this.poll(id)!));
    const questions = new Map(polls.map((p) => [String(p.id), p.question]));

    return {
      pod: { id: pod.id, name: pod.name, created_at: pod.created_at, expires_at: pod.expires_at },
      exported_at: Date.now(),
      // Aliases only. The user ids were random and per-pod; they identify nothing.
      participants: sql
        .exec<{ alias: string; messages: number }>(
          `SELECT u.alias, COUNT(m.id) AS messages
             FROM users u LEFT JOIN messages m ON m.user_id = u.id AND m.type = 'chat'
            GROUP BY u.id ORDER BY u.alias`,
        )
        .toArray(),
      polls: polls.map(({ question, options, counts }) => ({ question, options, counts })),
      transcript: sql
        .exec<{ alias: string; type: string; content: string; created_at: number }>(
          `SELECT u.alias, m.type, m.content, m.created_at
             FROM messages m JOIN users u ON u.id = m.user_id ORDER BY m.id`,
        )
        .toArray()
        .map((m) => ({
          at: new Date(m.created_at).toISOString(),
          alias: m.alias,
          type: m.type,
          // A poll line stores its poll id; a transcript wants the question.
          content: m.type === "poll" ? (questions.get(m.content) ?? m.content) : m.content,
        })),
    };
  }

  private whoFrom(req: Request): Person | undefined {
    const id = req.headers.get("Cookie")?.match(new RegExp(`(?:^|; )${COOKIE}=([^;]*)`))?.[1];
    return id ? this.person(id) : undefined;
  }

  /** ponytail: a removed identity stops resolving, so their cookie is dead — but the
   *  pod URL *is* the invite, so they can walk back in under a new name. A removal that
   *  sticks needs a rotating invite link, which is a Phase 7 decision. */
  private person(id: string): Person | undefined {
    return this.ctx.storage.sql
      .exec<Person>("SELECT id, alias, is_admin FROM users WHERE id = ? AND kicked = 0", id)
      .toArray()[0];
  }

  private open(person: Person): Response {
    const [client, server] = Object.values(new WebSocketPair());
    // A second tab is not a second arrival.
    const alreadyHere = this.socketsOf(person.id).length > 0;
    // A peer id per socket, minted here rather than carried in the cookie: a tab is
    // an endpoint, a person is not.
    const who: Who = { ...person, peer: crypto.randomUUID() };
    server.serializeAttachment(who);
    // Hibernation API — ws.accept() would keep this DO resident and billing forever.
    this.ctx.acceptWebSocket(server);
    // Its own peer id first: rtc.js needs it to know which end of a pair calls.
    this.send(server, meFragment(who.peer));
    if (!alreadyHere) this.say(who, "system", "joined", this.pod()!.id);
    this.roster();
    this.members();
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Who is in the pod, as opposed to which sockets are open. Rendered per viewer
   *  because only an admin is offered the buttons. */
  private members(): void {
    const online = new Set(
      this.ctx.getWebSockets().map((ws) => (ws.deserializeAttachment() as Who | null)?.id),
    );
    const rows = this.ctx.storage.sql
      .exec<Omit<Member, "online">>(
        "SELECT id, alias, is_admin FROM users WHERE kicked = 0 ORDER BY is_admin DESC, alias",
      )
      .toArray()
      .map((m) => ({ ...m, online: online.has(m.id) }));
    const locked = !!this.pod()?.locked;
    this.broadcast((viewer) => memberList(rows, rows.find((m) => m.id === viewer?.id), locked));
  }

  /** Every socket gets the list of *other* peers — so nobody has to filter themselves
   *  out, and the mesh cap is counted the same way everywhere. */
  private roster(leaving?: WebSocket): void {
    // A closing socket is still in getWebSockets(), and it is not a peer any more.
    const all = this.ctx
      .getWebSockets()
      .filter((ws) => ws !== leaving)
      .map((ws) => [ws, ws.deserializeAttachment() as Who | null] as const)
      .filter((pair): pair is readonly [WebSocket, Who] => pair[1] !== null);

    for (const [ws, me] of all) {
      const others = all.map(([, them]) => them).filter((them) => them.peer !== me.peer);
      this.send(ws, peerList(others, all.length > MAX_PEERS));
    }
  }

  /** ponytail: a signal for a peer who has gone is dropped — ICE gives up on its own,
   *  and telling the sender would leak who is still connected to someone who guessed. */
  private relay(from: Who, sig: Signal): void {
    for (const ws of this.ctx.getWebSockets()) {
      const them = ws.deserializeAttachment() as Who | null;
      // Both ends must be on *this* DO. A peer supplied that target id.
      if (them?.peer !== sig.to) continue;
      try {
        ws.send(JSON.stringify({ signal: sig.kind, from: from.peer, payload: sig.payload }));
      } catch {
        // Dead socket. The roster will catch up when its close handler runs.
      }
      return;
    }
  }

  /** No `await` anywhere below: `sql.exec` is synchronous, so this handler runs to
   *  completion with no yield point. Add an await here and the expiry check above it
   *  goes stale — re-check after it. */
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void {
    const parsed = parseIncoming(data);
    if (!parsed) return;

    const pod = this.pod();
    if (!pod || this.expired(pod)) return this.send(ws, errorFragment("This pod has expired."));
    if ("error" in parsed) return this.send(ws, errorFragment(parsed.error));

    const who = ws.deserializeAttachment() as Who | null;
    if (!who) return void ws.close(1011, "Unknown sender");

    if ("signal" in parsed) return this.relay(who, parsed.signal);

    // The attachment is a snapshot from connect time; the row is the authority on who
    // they are now. Removed mid-session, or demoted, lands here.
    const me = this.person(who.id);
    if (!me) {
      this.send(ws, removedNotice(pod));
      return void ws.close(4003, "Removed from pod");
    }
    if (pod.locked && !me.is_admin && ("chat" in parsed || "poll" in parsed))
      return this.send(ws, errorFragment("Only admins can send messages right now."));

    if ("typing" in parsed) return this.typing(me);
    if ("admin" in parsed) return this.moderate(ws, me, pod, parsed.admin);
    if ("chat" in parsed) return void this.say(me, "chat", parsed.chat, pod.id);
    if ("poll" in parsed) return this.openPoll(me, parsed.poll.question, parsed.poll.options, pod.id);
    return this.castVote(ws, me, parsed.vote.poll, parsed.vote.option);
  }

  /** Everyone but the typist's own tabs. Nothing is stored: a typing notice that
   *  outlived its socket would be a lie the pod had to remember to correct. */
  private typing(me: Person): void {
    for (const ws of this.ctx.getWebSockets()) {
      const them = ws.deserializeAttachment() as Who | null;
      if (them && them.id !== me.id) this.send(ws, typingNote(me.alias));
    }
  }

  /** Pod-local moderation. Re-checks the sender's admin row itself — the panel only
   *  decides what to draw, never what is allowed. */
  private moderate(ws: WebSocket, me: Person, pod: Pod, action: AdminAction): void {
    if (!me.is_admin) return this.send(ws, errorFragment("Only an admin can do that."));

    if (action.kind === "lock") {
      this.ctx.storage.sql.exec("UPDATE pod SET locked = ? WHERE rowid = 1", action.locked ? 1 : 0);
      this.say(me, "system", action.locked ? "locked the pod" : "unlocked the pod", pod.id);
      return this.members();
    }

    const target = this.person(action.user);
    if (!target) return this.send(ws, errorFragment("They are not in this pod."));
    if (target.id === me.id) return this.send(ws, errorFragment("That one is about you."));

    if (action.kind === "promote") {
      this.ctx.storage.sql.exec("UPDATE users SET is_admin = 1 WHERE id = ?", target.id);
      this.say(me, "system", `made ${target.alias} an admin`, pod.id);
      return this.members();
    }

    // An admin is not removable by another admin — the pod would have a way to end up
    // with nobody able to unlock it.
    if (target.is_admin) return this.send(ws, errorFragment("An admin cannot be removed."));
    this.ctx.storage.sql.exec("UPDATE users SET kicked = 1 WHERE id = ?", target.id);
    for (const sock of this.socketsOf(target.id)) {
      this.send(sock, removedNotice(pod));
      try {
        sock.close(4003, "Removed from pod");
      } catch {}
    }
    this.say(me, "system", `removed ${target.alias}`, pod.id);
    this.roster();
    this.members();
  }

  private openPoll(who: Person, question: string, options: string[], podId: string): void {
    const poll = this.ctx.storage.sql
      .exec<{ id: number }>(
        "INSERT INTO polls (question, options) VALUES (?, ?) RETURNING id",
        question,
        JSON.stringify(options),
      )
      .one().id;
    // The poll occupies a message slot so it keeps its place in the transcript.
    this.say(who, "poll", String(poll), podId, undefined, pollCard({ id: poll, question, options, counts: options.map(() => 0) }));
  }

  private castVote(ws: WebSocket, who: Person, pollId: number, option: number): void {
    const poll = this.poll(pollId);
    // A frame can name any poll and any index. Both have to be real.
    if (!poll) return this.send(ws, errorFragment("That poll is gone."));
    if (option >= poll.options.length) return this.send(ws, errorFragment("No such option."));

    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO votes (poll_id, user_id, choice) VALUES (?, ?, ?)",
      pollId,
      who.id,
      option,
    );

    // Tallies are the same for everyone, but "you voted for this" is not — so this
    // one broadcast is rendered per recipient.
    const fresh = this.poll(pollId)!;
    this.broadcast((viewer) => pollUpdate(this.viewFor(fresh, viewer?.id)));
  }

  private poll(id: number): Poll | undefined {
    const row = this.ctx.storage.sql
      .exec<{ id: number; question: string; options: string }>(
        "SELECT id, question, options FROM polls WHERE id = ?",
        id,
      )
      .toArray()[0];
    if (!row) return undefined;
    const choices = new Map(
      this.ctx.storage.sql
        .exec<{ user_id: string; choice: number }>(
          "SELECT user_id, choice FROM votes WHERE poll_id = ?",
          id,
        )
        .toArray()
        .map((v) => [v.user_id, v.choice] as const),
    );
    return { id: row.id, question: row.question, options: JSON.parse(row.options), choices };
  }

  private viewFor(poll: Poll, userId?: string): PollView {
    const counts = poll.options.map(() => 0);
    for (const choice of poll.choices.values()) if (choice < counts.length) counts[choice]++;
    return {
      id: poll.id,
      question: poll.question,
      options: poll.options,
      counts,
      mine: userId ? poll.choices.get(userId) : undefined,
    };
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const who = ws.deserializeAttachment() as Who | null;
    // Complete the handshake from our side. 1006 is not sendable, so it becomes 1000.
    try {
      ws.close(code === 1006 ? 1000 : code, reason);
    } catch {}
    // Their other tabs still count as present. Only the last one leaves. A removed
    // person has no row left to announce.
    const still = who && this.person(who.id);
    if (still && !this.socketsOf(who.id).some((other) => other !== ws))
      this.say(still, "system", "left", this.pod()?.id ?? "");
    // One fewer peer to call, whether or not the person left.
    this.roster(ws);
    this.members();
  }

  /** Persist, then broadcast. Nobody sees a line the pod would lose on eviction.
   *  Returns the message id, which an attachment needs to hang its bytes on. */
  private say(
    who: Person,
    type: "chat" | "system" | "poll" | "file",
    content: string,
    podId: string,
    file?: { mime: string; size: number },
    as?: Html,
  ): number {
    const created_at = Date.now();
    const id = this.ctx.storage.sql
      .exec<{ id: number }>(
        "INSERT INTO messages (user_id, content, type, created_at) VALUES (?, ?, ?, ?) RETURNING id",
        who.id,
        content,
        type,
        created_at,
      )
      .one().id;
    const row: Message = { id, user_id: who.id, alias: who.alias, content, type, created_at, ...file };
    // Rendered per recipient: your own lines sit on the other side of the thread.
    this.broadcast((viewer) => append(as ?? bubble(row, viewer?.id === who.id, podId)));
    return id;
  }

  private socketsOf(userId: string): WebSocket[] {
    return this.ctx
      .getWebSockets()
      .filter((ws) => (ws.deserializeAttachment() as Who | null)?.id === userId);
  }

  private pod(): Pod | undefined {
    return this.ctx.storage.sql.exec<Pod>("SELECT * FROM pod").toArray()[0];
  }

  private expired(pod: Pod): boolean {
    return Date.now() >= pod.expires_at;
  }

  private history(viewer: string, podId: string): Html[] {
    // The join reaches the file's type and size; the bytes stay in their row.
    const rows = this.ctx.storage.sql
      .exec<Message>(
        `SELECT m.id, m.user_id, u.alias, m.content, m.type, m.created_at, f.mime, f.size
           FROM messages m
           JOIN users u ON u.id = m.user_id
      LEFT JOIN files f ON f.message_id = m.id
          ORDER BY m.id DESC LIMIT ?`,
        HISTORY,
      )
      .toArray()
      .reverse();

    // ponytail: one extra query per poll row. Batch it if a pod ever holds hundreds.
    return rows.flatMap((m) => {
      if (m.type !== "poll") return [bubble(m, m.user_id === viewer, podId)];
      const poll = this.poll(Number(m.content));
      // A poll that lost its row leaves no husk.
      return poll ? [pollCard(this.viewFor(poll, viewer))] : [];
    });
  }

  /** One dead peer must not abort the broadcast to the rest of the pod. A function
   *  renders once per recipient — for the things that differ by who is reading. */
  private broadcast(make: Html | ((viewer?: Who) => Html)): void {
    for (const ws of this.ctx.getWebSockets()) {
      const them = (ws.deserializeAttachment() as Who | null) ?? undefined;
      this.send(ws, typeof make === "function" ? make(them) : make);
    }
  }

  private send(ws: WebSocket, fragment: Html): void {
    try {
      ws.send(fragment.value);
    } catch {
      try {
        ws.close(1011, "Send failed");
      } catch {}
    }
  }
}
