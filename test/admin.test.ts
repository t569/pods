import { env, SELF } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import { admin } from "../src/admin";

const TOKEN = "open-sesame";

const log = (id: string, name: string) => ({
  pod: { id, name, created_at: 1, expires_at: 2 },
  exported_at: 3,
  participants: [{ alias: "Ada", messages: 2 }],
  polls: [{ question: "Lunch?", options: ["Ramen", "Tacos"], counts: [1, 0] }],
  transcript: [
    { at: "2026-01-01T10:00:00.000Z", alias: "Ada", type: "chat", content: "keep this" },
    { at: "2026-01-01T10:01:00.000Z", alias: "Ada", type: "chat", content: "my card is 4111" },
  ],
});

async function seed(id: string, name: string) {
  await env.EXPORTS.put(`exports/${id}.json`, JSON.stringify(log(id, name)), {
    customMetadata: { name: encodeURIComponent(name), endedAt: "3" },
  });
}

/** Log in the way a browser does and keep the cookie. */
async function signIn(): Promise<string> {
  const res = await SELF.fetch("https://pods.test/admin/login", {
    method: "POST",
    body: new URLSearchParams({ token: TOKEN }),
    redirect: "manual",
  });
  expect(res.status).toBe(303);
  return res.headers.get("set-cookie")!.split(";")[0];
}

const get = (path: string, cookie: string) =>
  SELF.fetch(`https://pods.test${path}`, { headers: { cookie } });

const post = (path: string, cookie: string, body: Record<string, string>) =>
  SELF.fetch(`https://pods.test${path}`, {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams(body),
    redirect: "manual",
  });

let cookie: string;
beforeEach(async () => {
  await seed("pod-one", "Standup <b>notes</b>");
  await seed("pod-two", "Retro");
  cookie = await signIn();
});

test("with no token configured there is no admin surface at all", async () => {
  const res = await admin(new Request("https://pods.test/admin"), { ...env, ADMIN_TOKEN: undefined });
  expect(res.status).toBe(404);
});

test("the door stays shut without the right token", async () => {
  expect((await SELF.fetch("https://pods.test/admin")).status).toBe(401);
  expect((await get("/admin", "pod_admin=guessing")).status).toBe(401);

  const wrong = await SELF.fetch("https://pods.test/admin/login", {
    method: "POST",
    body: new URLSearchParams({ token: "open-sesam" }), // one character short
  });
  expect(wrong.status).toBe(401);
  // The cookie carries a digest, never the secret itself.
  expect(cookie).not.toContain(TOKEN);
});

test("lists exports and searches them by name or id", async () => {
  const all = await (await get("/admin", cookie)).text();
  expect(all).toContain("Standup &lt;b&gt;notes&lt;/b&gt;"); // escaped, as everywhere
  expect(all).toContain("Retro");

  expect(await (await get("/admin?q=retro", cookie)).text()).not.toContain("Standup");
  expect(await (await get("/admin?q=pod-one", cookie)).text()).toContain("Standup");
  expect(await (await get("/admin?q=nothing", cookie)).text()).toContain("Nothing matches");
});

test("edits a field and redacts a line", async () => {
  expect((await post("/admin/e/pod-one/rename", cookie, { name: "  Renamed  " })).status).toBe(303);
  expect((await post("/admin/e/pod-one/rename", cookie, { name: " " })).status).toBe(400);

  const detail = await (await get("/admin/e/pod-one", cookie)).text();
  expect(detail).toContain("Renamed");
  // The rename reaches the listing too, which reads metadata rather than the object.
  expect(await (await get("/admin?q=renamed", cookie)).text()).toContain("Renamed");

  expect((await post("/admin/e/pod-one/redact", cookie, { at: "1" })).status).toBe(303);
  const after = await (await get("/admin/e/pod-one", cookie)).text();
  expect(after).not.toContain("my card is 4111");
  expect(after).toContain("keep this");

  // An index is whatever the sender typed.
  expect((await post("/admin/e/pod-one/redact", cookie, { at: "99" })).status).toBe(400);
  expect((await post("/admin/e/pod-one/redact", cookie, { at: "-1" })).status).toBe(400);
  expect((await post("/admin/e/pod-one/redact", cookie, { at: "x" })).status).toBe(400);
});

test("soft delete moves it to the bin, and restore brings it back", async () => {
  expect((await post("/admin/e/pod-one/delete", cookie, {})).status).toBe(303);

  expect(await (await get("/admin", cookie)).text()).not.toContain("Standup");
  expect(await (await get("/admin/deleted", cookie)).text()).toContain("Standup");
  expect(await env.EXPORTS.get("exports/pod-one.json")).toBeNull();
  expect(await env.EXPORTS.get("deleted/pod-one.json")).not.toBeNull();

  expect((await post("/admin/d/pod-one/restore", cookie, {})).status).toBe(303);
  expect(await (await get("/admin", cookie)).text()).toContain("Standup");
  expect(await env.EXPORTS.get("deleted/pod-one.json")).toBeNull();
});

test("hard delete needs the bin and the exact id typed back", async () => {
  // A live export cannot be purged; it has to be deleted first.
  expect((await post("/admin/d/pod-one/purge", cookie, { confirm: "pod-one" })).status).toBe(404);
  await post("/admin/e/pod-one/delete", cookie, {});

  expect((await post("/admin/d/pod-one/purge", cookie, { confirm: "" })).status).toBe(400);
  expect((await post("/admin/d/pod-one/purge", cookie, { confirm: "pod-two" })).status).toBe(400);
  expect(await env.EXPORTS.get("deleted/pod-one.json")).not.toBeNull();

  expect((await post("/admin/d/pod-one/purge", cookie, { confirm: "pod-one" })).status).toBe(303);
  expect(await env.EXPORTS.get("deleted/pod-one.json")).toBeNull();
  expect(await env.EXPORTS.get("exports/pod-one.json")).toBeNull();
});

test("a pod id cannot climb out of its prefix", async () => {
  for (const id of ["../secrets", "..%2Fsecrets", "pod one", "a".repeat(65)])
    expect((await get(`/admin/e/${encodeURIComponent(id)}`, cookie)).status).toBe(404);
});

test("admin pages are not indexable and carry the security headers", async () => {
  const res = await get("/admin", cookie);
  expect(res.headers.get("x-robots-tag")).toContain("noindex");
  expect(res.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
});
