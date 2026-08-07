// Admin over the sunset exports in R2 — and nothing else.
//
// Live pods are deliberately out of reach: `idFromName` means they cannot be
// enumerated, and there is no cross-pod table to join. Exports are the one thing that
// outlives a pod on purpose, so they are the one thing an admin can hold. Soft delete
// lives here too, for the same reason: an export is already a kept record, whereas a
// live pod's data is promised to be gone the moment its TTL fires.
import { MAX_NAME } from "./ext";
import { html, page, type Html } from "./html";
import type { Env } from "./pod";
import { layout } from "./views";

const COOKIE = "pod_admin";
const LIVE = "exports/";
const BIN = "deleted/";
/** R2 keys are built from this, so it may never contain a slash or a dot. */
const POD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const NOINDEX = { "x-robots-tag": "noindex, nofollow" };

type Row = { id: string; name: string; size: number; at: string };

type Log = {
  pod: { id: string; name: string; created_at: number; expires_at: number };
  exported_at: number;
  participants: { alias: string; messages: number }[];
  polls: { question: string; options: string[]; counts: number[] }[];
  transcript: { at: string; alias: string; type: string; content: string }[];
};

export async function admin(req: Request, env: Env): Promise<Response> {
  // Fail closed. With no token configured there is no admin surface to find.
  if (!env.ADMIN_TOKEN) return new Response("Not found", { status: 404 });

  const url = new URL(req.url);
  const path = url.pathname.slice("/admin".length) || "/";
  const post = req.method === "POST";

  if (path === "/login" && post) return login(req, env, url);
  if (!(await authorised(req, env))) return page(loginPage(false), { status: 401, headers: NOINDEX });
  if (path === "/logout" && post) return seeOther("/admin", expireCookie(url));

  const q = (url.searchParams.get("q") ?? "").trim();
  if (path === "/") return render(listPage(await list(env, LIVE, q), q, false));
  if (path === "/deleted") return render(listPage(await list(env, BIN, q), q, true));

  // /e/{id} is a live export, /d/{id} one already in the bin.
  const match = path.match(/^\/([ed])\/([^/]+)(?:\/(rename|redact|delete|restore|purge))?$/);
  if (!match) return new Response("Not found", { status: 404, headers: NOINDEX });

  const [, where, id, action] = match;
  if (!POD_ID.test(id)) return new Response("Not found", { status: 404, headers: NOINDEX });
  const prefix = where === "e" ? LIVE : BIN;

  const log = await read(env, prefix, id);
  if (!log) return new Response("No such export", { status: 404, headers: NOINDEX });

  if (!action) return render(detailPage(id, log, prefix === BIN));
  if (!post) {
    // The only destructive action gets a page of its own to think on.
    if (action === "purge") return render(purgePage(id, log));
    return new Response("Method not allowed", { status: 405, headers: NOINDEX });
  }

  const form = await req.formData();
  switch (action) {
    case "rename": {
      const name = String(form.get("name") ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
      if (!name) return render(detailPage(id, log, prefix === BIN, "A pod needs a name."), 400);
      log.pod.name = name;
      await write(env, prefix, id, log);
      return seeOther(`/admin/${where}/${id}`);
    }
    case "redact": {
      // An index from a form is whatever the sender typed. Bound it against the array.
      const at = Number(form.get("at"));
      if (!Number.isInteger(at) || at < 0 || at >= log.transcript.length)
        return render(detailPage(id, log, prefix === BIN, "That line is already gone."), 400);
      log.transcript.splice(at, 1);
      await write(env, prefix, id, log);
      return seeOther(`/admin/${where}/${id}`);
    }
    case "delete":
      if (prefix !== LIVE) return new Response("Already deleted", { status: 409, headers: NOINDEX });
      await move(env, LIVE, BIN, id, log);
      return seeOther("/admin");
    case "restore":
      if (prefix !== BIN) return new Response("Not deleted", { status: 409, headers: NOINDEX });
      await move(env, BIN, LIVE, id, log);
      return seeOther("/admin/deleted");
    case "purge": {
      if (prefix !== BIN) return new Response("Delete it first", { status: 409, headers: NOINDEX });
      // Typing the id back is the confirmation. Nothing here is recoverable.
      if (String(form.get("confirm") ?? "").trim() !== id)
        return render(purgePage(id, log, "Type the pod id exactly to confirm."), 400);
      await env.EXPORTS.delete(BIN + id + ".json");
      return seeOther("/admin/deleted");
    }
  }
  return new Response("Not found", { status: 404, headers: NOINDEX });
}

const render = (body: Html, status = 200) => page(body, { status, headers: NOINDEX });
const seeOther = (location: string, cookie?: string) =>
  new Response(null, {
    status: 303,
    headers: cookie ? { Location: location, "Set-Cookie": cookie } : { Location: location },
  });

// --- the door ---------------------------------------------------------------

/** Constant time, so a wrong token leaks nothing about how wrong it was. */
function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  // timingSafeEqual demands equal lengths, and a length mismatch is already a no.
  return left.byteLength === right.byteLength && crypto.subtle.timingSafeEqual(left, right);
}

/** The cookie holds a digest, not the secret itself, so a stolen jar is not the key
 *  to anything else the operator reused that token for. */
async function digest(token: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authorised(req: Request, env: Env): Promise<boolean> {
  const cookie = req.headers.get("Cookie")?.match(new RegExp(`(?:^|; )${COOKIE}=([^;]*)`))?.[1];
  return !!cookie && sameSecret(cookie, await digest(env.ADMIN_TOKEN!));
}

async function login(req: Request, env: Env, url: URL): Promise<Response> {
  const token = String((await req.formData()).get("token") ?? "");
  if (!sameSecret(token, env.ADMIN_TOKEN!))
    return page(loginPage(true), { status: 401, headers: NOINDEX });

  const secure = url.protocol === "https:" ? "; Secure" : "";
  return seeOther(
    "/admin",
    `${COOKIE}=${await digest(token)}; Path=/admin; HttpOnly; SameSite=Strict${secure}; Max-Age=43200`,
  );
}

const expireCookie = (url: URL) =>
  `${COOKIE}=; Path=/admin; HttpOnly; SameSite=Strict${url.protocol === "https:" ? "; Secure" : ""}; Max-Age=0`;

// --- R2 as the registry -----------------------------------------------------

/** ponytail: one page of 1000, filtered in memory. R2 `list` is the only index there
 *  is — deliberately, since a table of pods would be the cross-pod registry this
 *  product does not have. Add a cursor when someone has more sunset pods than this. */
async function list(env: Env, prefix: string, q: string): Promise<Row[]> {
  const listed = await env.EXPORTS.list({ prefix, include: ["customMetadata"], limit: 1000 });
  const rows = listed.objects.map((o) => ({
    id: o.key.slice(prefix.length).replace(/\.json$/, ""),
    name: decodeURIComponent(o.customMetadata?.name ?? "") || "(unnamed)",
    size: o.size,
    at: o.uploaded.toISOString(),
  }));
  if (!q) return rows;
  const needle = q.toLowerCase();
  return rows.filter(
    (r) => r.name.toLowerCase().includes(needle) || r.id.toLowerCase().includes(needle),
  );
}

async function read(env: Env, prefix: string, id: string): Promise<Log | null> {
  const object = await env.EXPORTS.get(`${prefix}${id}.json`);
  if (!object) return null;
  try {
    return (await object.json()) as Log;
  } catch {
    return null; // an object that is not one of ours
  }
}

const write = (env: Env, prefix: string, id: string, log: Log) =>
  env.EXPORTS.put(`${prefix}${id}.json`, JSON.stringify(log), {
    httpMetadata: { contentType: "application/json" },
    customMetadata: { name: encodeURIComponent(log.pod.name), endedAt: String(log.exported_at) },
  });

/** R2 has no rename. Write the copy first and only then drop the original, so a
 *  failure halfway leaves a duplicate rather than a hole. */
async function move(env: Env, from: string, to: string, id: string, log: Log): Promise<void> {
  await write(env, to, id, log);
  await env.EXPORTS.delete(`${from}${id}.json`);
}

// --- pages ------------------------------------------------------------------

const loginPage = (failed: boolean) =>
  layout(
    "Admin",
    html`<main class="centered">
      <h1>Admin</h1>
      <p class="muted">Sunset exports only. Live pods are not reachable from here.</p>
      <form method="post" action="/admin/login">
        <label for="token">Token</label>
        <input id="token" name="token" type="password" autocomplete="off" required autofocus />
        <p class="error">${failed && "That token is not right."}</p>
        <button type="submit">Enter</button>
      </form>
    </main>`,
  );

const listPage = (rows: Row[], q: string, bin: boolean) =>
  layout(
    bin ? "Deleted exports" : "Exports",
    html`<main class="admin">
      <header>
        <h1>${bin ? "Deleted exports" : "Exports"}</h1>
        <nav class="muted">
          <a href="/admin">Exports</a> · <a href="/admin/deleted">Deleted</a> ·
          <form method="post" action="/admin/logout" class="inline">
            <button type="submit" class="link">Log out</button>
          </form>
        </nav>
      </header>

      <form method="get" action="${bin ? "/admin/deleted" : "/admin"}" class="search" role="search">
        <input name="q" value="${q}" placeholder="Search name or pod id" aria-label="Search" />
        <button type="submit">Search</button>
      </form>

      ${rows.length === 0
        ? html`<p class="muted">${q ? "Nothing matches that." : "Nothing here."}</p>`
        : html`<table>
            <thead>
              <tr>
                <th>Pod</th>
                <th>Ended</th>
                <th>Size</th>
              </tr>
            </thead>
            <tbody>
              ${rows.map(
                (r) => html`<tr>
                  <td><a href="/admin/${bin ? "d" : "e"}/${r.id}">${r.name}</a><br /><code class="muted">${r.id}</code></td>
                  <td>${r.at.slice(0, 16).replace("T", " ")}</td>
                  <td>${Math.ceil(r.size / 1024)} KB</td>
                </tr>`,
              )}
            </tbody>
          </table>`}
    </main>`,
  );

const detailPage = (id: string, log: Log, bin: boolean, error?: string) =>
  layout(
    log.pod.name,
    html`<main class="admin">
      <header>
        <h1>${log.pod.name}</h1>
        <p class="muted">
          <code>${id}</code> · ${log.participants.length} people ·
          ${log.transcript.length} lines · ended ${new Date(log.exported_at).toUTCString()}
        </p>
        <nav class="muted"><a href="${bin ? "/admin/deleted" : "/admin"}">← Back</a></nav>
      </header>
      <p class="error">${error}</p>

      <form method="post" action="/admin/${bin ? "d" : "e"}/${id}/rename" class="search">
        <input name="name" value="${log.pod.name}" maxlength="${MAX_NAME}" aria-label="Pod name" />
        <button type="submit">Rename</button>
      </form>

      <h2>Participants</h2>
      <ul class="peers">
        ${log.participants.map((p) => html`<li>${p.alias} (${p.messages})</li>`)}
      </ul>

      ${log.polls.length > 0 &&
      html`<h2>Polls</h2>
        <ul class="admin-polls">
          ${log.polls.map(
            (poll) => html`<li>
              <strong>${poll.question}</strong>
              <ul>
                ${poll.options.map((o, i) => html`<li>${o} — ${poll.counts[i]}</li>`)}
              </ul>
            </li>`,
          )}
        </ul>`}

      <h2>Transcript</h2>
      <table>
        <tbody>
          ${log.transcript.map(
            (line, i) => html`<tr>
              <td class="muted">${line.at.slice(11, 16)}</td>
              <td>${line.alias}</td>
              <td>${line.content}</td>
              <td>
                <form method="post" action="/admin/${bin ? "d" : "e"}/${id}/redact" class="inline">
                  <input type="hidden" name="at" value="${i}" />
                  <button type="submit" class="link" aria-label="Redact this line">Redact</button>
                </form>
              </td>
            </tr>`,
          )}
        </tbody>
      </table>

      <div class="danger">
        ${bin
          ? html`<form method="post" action="/admin/d/${id}/restore" class="inline">
                <button type="submit">Restore</button>
              </form>
              <a class="danger-link" href="/admin/d/${id}/purge">Delete permanently</a>`
          : html`<form method="post" action="/admin/e/${id}/delete" class="inline">
              <button type="submit">Delete</button>
            </form>`}
      </div>
    </main>`,
  );

const purgePage = (id: string, log: Log, error?: string) =>
  layout(
    "Delete permanently",
    html`<main class="centered">
      <h1>Delete ${log.pod.name} permanently?</h1>
      <p class="muted">
        This erases the only remaining copy of ${log.transcript.length} lines from
        ${log.participants.length} people. The pod itself was wiped when it expired.
        Nothing here can be recovered.
      </p>
      <form method="post" action="/admin/d/${id}/purge">
        <label for="confirm">Type <code>${id}</code> to confirm</label>
        <input id="confirm" name="confirm" autocomplete="off" required autofocus />
        <p class="error">${error}</p>
        <button type="submit" class="danger-button">Delete permanently</button>
      </form>
      <p class="muted"><a href="/admin/d/${id}">Cancel</a></p>
    </main>`,
  );
