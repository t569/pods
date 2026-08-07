import type { Env } from "./pod";
import { page } from "./html";
import { createPage } from "./views";

export { PodDO } from "./pod";

const TTL_MINUTES = [15, 30, 60, 120];
const MAX_NAME = 64;
const POD_ID = /^[A-Za-z0-9_-]{22}$/;

/** 128 bits of entropy, base64url. Invariant #3 — the DO ID is only as secret as this. */
export const newPodId = () =>
  btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/" && req.method === "GET") return page(createPage(TTL_MINUTES));

    if (url.pathname === "/pods" && req.method === "POST") {
      const form = await req.formData();
      const name = String(form.get("name") ?? "").trim().slice(0, MAX_NAME) || "Untitled pod";
      const ttl = Number(form.get("ttl"));
      if (!TTL_MINUTES.includes(ttl)) return new Response("Bad TTL", { status: 400 });

      const podId = newPodId();
      await env.POD.get(env.POD.idFromName(podId)).init(podId, name, ttl);
      return Response.redirect(new URL(`/p/${podId}`, url).toString(), 303);
    }

    const match = url.pathname.match(/^\/p\/([^/]+)(?:\/join)?$/);
    // Reject a malformed ID here rather than spinning up a DO for it.
    if (match && POD_ID.test(match[1]))
      return env.POD.get(env.POD.idFromName(match[1])).fetch(req);

    return new Response("Not found", { status: 404 });
  },
};
