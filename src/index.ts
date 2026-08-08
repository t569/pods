import { admin } from "./admin";
import { MAX_NAME } from "./ext";
import { page } from "./html";
import type { Env } from "./pod";
import { createPage } from "./views";

export { PodDO } from "./pod";

const TTL_MINUTES = [15, 30, 60, 90, 120];
const POD_ID = /^[A-Za-z0-9_-]{22}$/;

/** Defence in depth — every page already escapes through html``, this is the belt.
 *  script-src is plain 'self': there is no inline script and no `hx-on::` attribute
 *  anywhere, so neither 'unsafe-inline' nor 'unsafe-eval' is needed. Keep it that way;
 *  the browser test fails the moment something needs either. style-src does need
 *  'unsafe-inline', for the `style="--pct:"` on poll bars. */
const SECURITY = {
  "content-security-policy": [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "connect-src 'self' ws: wss:",
    "media-src 'self' blob:",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** 128 bits of entropy, base64url. Invariant #3 — the DO ID is only as secret as this. */
export const newPodId = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function route(req: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/" && req.method === "GET") return page(createPage(TTL_MINUTES));

  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return admin(req, env);

  if (url.pathname === "/pods" && req.method === "POST") {
    const form = await req.formData();
    const name = String(form.get("name") ?? "").trim().slice(0, MAX_NAME) || "Untitled pod";
    const ttl = Number(form.get("ttl"));
    if (!TTL_MINUTES.includes(ttl)) return new Response("Bad TTL", { status: 400 });

    const podId = newPodId();
    await env.POD.get(env.POD.idFromName(podId)).init(podId, name, ttl);
    return Response.redirect(new URL(`/p/${podId}`, url).toString(), 303);
  }

  const match = url.pathname.match(/^\/p\/([^/]+)(?:\/(?:join|upload|a\/\d+))?$/);
  // Reject a malformed ID here rather than spinning up a DO for it.
  if (match && POD_ID.test(match[1])) return env.POD.get(env.POD.idFromName(match[1])).fetch(req);

  return new Response("Not found", { status: 404 });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const res = await route(req, env, url);

    // A 101 has no body to protect and its headers are the handshake's; leave it be.
    if (res.status === 101) return res;
    const headers = new Headers(res.headers);
    for (const [key, value] of Object.entries(SECURITY)) headers.set(key, value);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
