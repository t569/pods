import { DurableObject } from "cloudflare:workers";
import schema from "../schema.sql";
import { page } from "./html";
import { lobby } from "./views";

export interface Env {
  POD: DurableObjectNamespace<PodDO>;
}

export type Pod = {
  id: string;
  name: string;
  created_at: number;
  expires_at: number;
};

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

  async fetch(): Promise<Response> {
    const pod = this.ctx.storage.sql.exec<Pod>("SELECT * FROM pod").toArray()[0];
    // Unguessable ID, so a miss means "never created" — same answer as "wrong ID".
    if (!pod) return new Response("Pod not found", { status: 404 });
    // ponytail: expiry is checked on read, not enforced by a timer. The alarm that
    // freezes, exports and nukes is Phase 5 — until then an expired pod just stops
    // answering while its rows sit there.
    if (Date.now() >= pod.expires_at) return new Response("Pod expired", { status: 410 });
    return page(lobby(pod));
  }
}
