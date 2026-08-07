import { DurableObject } from "cloudflare:workers";
import schema from "../schema.sql";
import { cleanAlias, MAX_PEERS, parseIncoming, type Signal } from "./ext";
import { page, type Html } from "./html";
import {
  append,
  bubble,
  errorFragment,
  joinPage,
  lobby,
  meFragment,
  peerList,
  pollCard,
  pollUpdate,
  sunsetNotice,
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
};

/** Who you are in this pod, from the cookie. */
type Person = { id: string; alias: string };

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

    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      // No identity, no socket. The page they came from would have sent them to /join.
      if (!who) return new Response("Join the pod first", { status: 401 });
      return this.open(who);
    }

    if (new URL(req.url).pathname.endsWith("/join") && req.method === "POST")
      return this.enrol(req, pod);

    return who ? page(lobby(pod, who.alias, this.history(who.id))) : page(joinPage(pod));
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
    this.ctx.storage.sql.exec("INSERT INTO users (id, alias) VALUES (?, ?)", id, alias);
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

  /** ponytail: the log is the transcript, the participants and the poll results —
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
    if (!id) return undefined;
    return this.ctx.storage.sql
      .exec<Person>("SELECT id, alias FROM users WHERE id = ?", id)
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
    if (!alreadyHere) this.say(who, "system", "joined");
    this.roster();
    return new Response(null, { status: 101, webSocket: client });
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

    if ("chat" in parsed) return this.say(who, "chat", parsed.chat);
    if ("poll" in parsed) return this.openPoll(who, parsed.poll.question, parsed.poll.options);
    if ("signal" in parsed) return this.relay(who, parsed.signal);
    return this.castVote(ws, who, parsed.vote.poll, parsed.vote.option);
  }

  private openPoll(who: Who, question: string, options: string[]): void {
    const poll = this.ctx.storage.sql
      .exec<{ id: number }>(
        "INSERT INTO polls (question, options) VALUES (?, ?) RETURNING id",
        question,
        JSON.stringify(options),
      )
      .one().id;
    // The poll occupies a message slot so it keeps its place in the transcript.
    this.say(who, "poll", String(poll), pollCard({ id: poll, question, options, counts: options.map(() => 0) }));
  }

  private castVote(ws: WebSocket, who: Who, pollId: number, option: number): void {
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
    for (const peer of this.ctx.getWebSockets()) {
      const them = peer.deserializeAttachment() as Who | null;
      this.send(peer, pollUpdate(this.viewFor(fresh, them?.id)));
    }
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
    // Their other tabs still count as present. Only the last one leaves.
    if (who && !this.socketsOf(who.id).some((other) => other !== ws)) this.say(who, "system", "left");
    // One fewer peer to call, whether or not the person left.
    this.roster(ws);
  }

  /** Persist, then broadcast. Nobody sees a line the pod would lose on eviction. */
  private say(who: Who, type: "chat" | "system" | "poll", content: string, as?: Html): void {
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
    this.broadcast(append(as ?? bubble({ id, alias: who.alias, content, type, created_at })));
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

  private history(viewer: string): Html[] {
    const rows = this.ctx.storage.sql
      .exec<Message>(
        `SELECT m.id, u.alias, m.content, m.type, m.created_at
           FROM messages m JOIN users u ON u.id = m.user_id
          ORDER BY m.id DESC LIMIT ?`,
        HISTORY,
      )
      .toArray()
      .reverse();

    // ponytail: one extra query per poll row. Batch it if a pod ever holds hundreds.
    return rows.flatMap((m) => {
      if (m.type !== "poll") return [bubble(m)];
      const poll = this.poll(Number(m.content));
      // A poll that lost its row leaves no husk.
      return poll ? [pollCard(this.viewFor(poll, viewer))] : [];
    });
  }

  /** One dead peer must not abort the broadcast to the rest of the pod. */
  private broadcast(fragment: Html): void {
    for (const ws of this.ctx.getWebSockets()) this.send(ws, fragment);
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
