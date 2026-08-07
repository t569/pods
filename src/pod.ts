import { DurableObject } from "cloudflare:workers";
import schema from "../schema.sql";
import { parseIncoming } from "./ext";
import { page, type Html } from "./html";
import { errorFragment, lobby, messageFragment, type Message } from "./views";

export interface Env {
  POD: DurableObjectNamespace<PodDO>;
}

export type Pod = {
  id: string;
  name: string;
  created_at: number;
  expires_at: number;
};

/** Per-socket identity. Class fields die on hibernation; this lives in the socket. */
type Who = { id: string; alias: string };

// ponytail: last 200 on join. A 2h pod can outrun any single page render.
const HISTORY = 200;

export class PodDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Runs on every wake, not just creation. CREATE TABLE IF NOT EXISTS makes that free.
    ctx.storage.sql.exec(schema);
  }

  /** Called once by the router at creation. Idempotent: rowid 1 or nothing, so a
   *  retried create can never re-arm a live pod's clock. */
  init(id: string, name: string, ttlMinutes: number): void {
    const now = Date.now();
    this.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO pod (rowid, id, name, created_at, expires_at) VALUES (1, ?, ?, ?, ?)",
      id,
      name,
      now,
      now + ttlMinutes * 60_000,
    );
  }

  async fetch(req: Request): Promise<Response> {
    const pod = this.pod();
    // Unguessable ID, so a miss means "never created" — same answer as "wrong ID".
    if (!pod) return new Response("Pod not found", { status: 404 });
    // ponytail: expiry is checked on read, not enforced by a timer. The alarm that
    // freezes, exports and nukes is Phase 5 — until then an expired pod just stops
    // answering while its rows sit there.
    if (this.expired(pod)) return new Response("Pod expired", { status: 410 });

    if (req.headers.get("Upgrade")?.toLowerCase() === "websocket") return this.join();
    return page(lobby(pod, this.history()));
  }

  private join(): Response {
    const [client, server] = Object.values(new WebSocketPair());
    // ponytail: server-assigned alias. Wire up a chosen one when someone asks for it.
    const id = crypto.randomUUID();
    const who: Who = { id, alias: `Guest ${id.slice(0, 4)}` };
    this.ctx.storage.sql.exec("INSERT INTO users (id, alias) VALUES (?, ?)", who.id, who.alias);
    server.serializeAttachment(who);
    // Hibernation API — ws.accept() would keep this DO resident and billing forever.
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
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

    const created_at = Date.now();
    const id = this.ctx.storage.sql
      .exec<{ id: number }>(
        "INSERT INTO messages (user_id, content, created_at) VALUES (?, ?, ?) RETURNING id",
        who.id,
        parsed.ok,
        created_at,
      )
      .one().id;

    // Persisted before broadcast: nobody sees a message the pod would lose on eviction.
    this.broadcast(messageFragment({ id, alias: who.alias, content: parsed.ok, created_at }));
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    // Complete the handshake from our side. 1006 is not sendable, so it becomes 1000.
    try {
      ws.close(code === 1006 ? 1000 : code, reason);
    } catch {}
  }

  private pod(): Pod | undefined {
    return this.ctx.storage.sql.exec<Pod>("SELECT * FROM pod").toArray()[0];
  }

  private expired(pod: Pod): boolean {
    return Date.now() >= pod.expires_at;
  }

  private history(): Message[] {
    return this.ctx.storage.sql
      .exec<Message>(
        `SELECT m.id, u.alias, m.content, m.created_at
           FROM messages m JOIN users u ON u.id = m.user_id
          ORDER BY m.id DESC LIMIT ?`,
        HISTORY,
      )
      .toArray()
      .reverse();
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
