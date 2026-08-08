import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import { MAX_FILE } from "../src/ext";
import type { PodDO } from "../src/pod";

const pod = (podId: string) => env.POD.get(env.POD.idFromName(podId));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Join, then open a socket, the way a browser would. */
async function join(stub: DurableObjectStub<PodDO>, podId: string, alias: string) {
  const enrolled = await stub.fetch(`https://pod/p/${podId}/join`, {
    method: "POST",
    body: new URLSearchParams({ alias }),
    redirect: "manual",
  });
  const cookie = enrolled.headers.get("set-cookie")!.split(";")[0];

  const upgraded = await stub.fetch(`https://pod/p/${podId}`, {
    headers: { Upgrade: "websocket", Cookie: cookie },
  });
  const ws = upgraded.webSocket!;
  ws.accept();
  const frames: string[] = [];
  ws.addEventListener("message", (e) => {
    frames.push(String(e.data));
  });
  await settle();

  const send = async (frame: unknown) => {
    ws.send(JSON.stringify(frame));
    await settle();
  };
  const upload = (body: BodyInit) =>
    stub.fetch(`https://pod/p/${podId}/upload`, { method: "POST", body, headers: { Cookie: cookie } });
  const last = (match: string) => frames.filter((f) => f.includes(match)).at(-1) ?? "";
  return { ws, frames, cookie, send, upload, last };
}

const filed = (file: File) => {
  const form = new FormData();
  form.append("file", file);
  return form;
};

test("the first person in runs the pod, and only they are offered the buttons", async () => {
  const podId = "who-runs-it";
  const stub = pod(podId);
  await stub.init(podId, "Group", 15);

  const ada = await join(stub, podId, "Ada");
  const bob = await join(stub, podId, "Bob");
  await settle();

  expect(ada.last('id="members"')).toContain('"kick"');
  expect(ada.last('id="members"')).toContain("admin");
  // Bob is in the same list and is offered nothing — and `is_admin` is a number, so
  // a plain `&&` on it would render a stray 0 into the panel instead of nothing.
  expect(bob.last('id="members"')).toContain("Ada");
  expect(bob.last('id="members"')).not.toContain('"kick"');
  expect(bob.last('id="members"')).not.toMatch(/>\s*0\s*</);

  // And the panel is only a drawing: the server checks again when a button is pressed.
  await bob.send({ kick: "anyone" });
  expect(bob.last('id="pod-error"')).toContain("Only an admin");
});

test("an attachment is stored, served as itself, and never as what it claimed", async () => {
  const podId = "attachments";
  const stub = pod(podId);
  await stub.init(podId, "Files", 15);
  const ada = await join(stub, podId, "Ada");

  const ok = await ada.upload(filed(new File(["a fake png"], "holiday.png", { type: "image/png" })));
  expect(ok.status).toBe(204);
  await settle();

  // The bubble points at the pod's own route, and the id in it is the message's.
  const bubble = ada.last("/a/");
  const id = Number(bubble.match(new RegExp(`/p/${podId}/a/(\\d+)`))![1]);
  expect(bubble).toContain("holiday.png");

  const served = await stub.fetch(`https://pod/p/${podId}/a/${id}`, {
    headers: { Cookie: ada.cookie },
  });
  expect(served.status).toBe(200);
  expect(served.headers.get("content-type")).toBe("image/png");
  expect(served.headers.get("content-disposition")).toContain("inline");
  expect(await served.text()).toBe("a fake png");

  // A type we do not recognise is bytes to download, never a document to render.
  await ada.upload(filed(new File(["<script>alert(1)</script>"], "x.html", { type: "text/html" })));
  await settle();
  const evil = Number(ada.last("/a/").match(new RegExp(`/p/${podId}/a/(\\d+)`))![1]);
  const back = await stub.fetch(`https://pod/p/${podId}/a/${evil}`, {
    headers: { Cookie: ada.cookie },
  });
  expect(back.headers.get("content-type")).toBe("application/octet-stream");
  expect(back.headers.get("content-disposition")).toContain("attachment");

  // Nobody without a name in this pod gets at either of them.
  expect((await stub.fetch(`https://pod/p/${podId}/a/${id}`)).status).toBe(401);
  expect((await stub.fetch(`https://pod/p/${podId}/upload`, { method: "POST" })).status).toBe(401);

  const huge = new File([new Uint8Array(MAX_FILE + 1)], "big.bin");
  expect((await ada.upload(filed(huge))).status).toBe(413);
  expect((await ada.upload(new FormData())).status).toBe(400);
});

test("locking the pod holds everyone but the admins", async () => {
  const podId = "locked-pod";
  const stub = pod(podId);
  await stub.init(podId, "Locked", 15);
  const ada = await join(stub, podId, "Ada");
  const bob = await join(stub, podId, "Bob");

  await ada.send({ lock: 1 });
  await bob.send({ message: "can I still talk" });
  expect(bob.last('id="pod-error"')).toContain("Only admins can send");
  expect((await bob.upload(filed(new File(["x"], "x.png", { type: "image/png" })))).status).toBe(403);

  await ada.send({ message: "I can" });
  expect(ada.frames.join()).toContain("I can");

  // Promotion lifts it for that person, without unlocking the pod.
  const bobId = await runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<{ id: string }>("SELECT id FROM users WHERE alias = 'Bob'").one().id,
  );
  await ada.send({ promote: bobId });
  await bob.send({ message: "now I can too" });
  expect(bob.frames.join()).toContain("now I can too");

  // An admin cannot be removed — a pod must never end up with nobody able to unlock it.
  await ada.send({ kick: bobId });
  expect(ada.last('id="pod-error"')).toContain("cannot be removed");
});

test("removing someone ends their session and their identity", async () => {
  const podId = "removals";
  const stub = pod(podId);
  await stub.init(podId, "Bouncer", 15);
  const ada = await join(stub, podId, "Ada");
  const bob = await join(stub, podId, "Bob");

  const bobId = await runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec<{ id: string }>("SELECT id FROM users WHERE alias = 'Bob'").one().id,
  );
  await ada.send({ kick: bobId });
  await settle();

  expect(bob.last('id="pod"')).toContain("removed you");
  expect(ada.frames.join()).toContain("removed Bob");
  // The cookie stops resolving, so the page falls back to the join form.
  const page = await stub.fetch(`https://pod/p/${podId}`, { headers: { Cookie: bob.cookie } });
  expect(await page.text()).toContain('name="alias"');
  expect((await bob.upload(filed(new File(["x"], "x.png", { type: "image/png" })))).status).toBe(401);
  // And they are gone from the panel Ada is looking at.
  expect(ada.last('id="members"')).not.toContain("Bob");
});

test("attachments are named in the export and their bytes leave with the pod", async () => {
  const podId = "files-die";
  const stub = pod(podId);
  await stub.init(podId, "Wipe", 15);
  const ada = await join(stub, podId, "Ada");
  await ada.upload(filed(new File(["secret bytes"], "notes.pdf", { type: "application/pdf" })));
  await settle();

  expect(await runDurableObjectAlarm(stub)).toBe(true);
  const log = (await (await env.EXPORTS.get(`exports/${podId}.json`))!.json()) as any;
  expect(log.transcript.map((t: any) => t.content)).toContain("notes.pdf");
  expect(JSON.stringify(log)).not.toContain("secret bytes");

  const left = await runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec("SELECT COUNT(*) AS n FROM files").one().n,
  );
  expect(left).toBe(0);
});
