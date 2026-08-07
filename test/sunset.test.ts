import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, test } from "vitest";
import type { PodDO } from "../src/pod";

const pod = (podId: string) => env.POD.get(env.POD.idFromName(podId));
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** Join and open a socket the way a browser would, so the content under test got
 *  there through the real path rather than being written straight into SQLite. */
async function speak(stub: DurableObjectStub<PodDO>, podId: string, alias: string, lines: string[]) {
  const join = await stub.fetch(`https://pod/p/${podId}/join`, {
    method: "POST",
    body: new URLSearchParams({ alias }),
    redirect: "manual",
  });
  const cookie = join.headers.get("set-cookie")!.split(";")[0];

  const upgraded = await stub.fetch(`https://pod/p/${podId}`, {
    headers: { Upgrade: "websocket", Cookie: cookie },
  });
  const ws = upgraded.webSocket!;
  ws.accept();
  const frames: string[] = [];
  ws.addEventListener("message", (e) => {
    frames.push(String(e.data)); // a block body: workerd warns if a handler returns a value
  });

  for (const message of lines) ws.send(JSON.stringify({ message }));
  await settle();
  return { ws, frames };
}

test("creation arms one alarm, and creating again never moves it", async () => {
  const stub = pod("arm-once");
  await stub.init("arm-once", "Ticking", 15);

  const armed = await runInDurableObject(stub, (_i, state) => state.storage.getAlarm());
  expect(armed).toBeGreaterThan(Date.now());

  // A retried create must not extend the life of a pod that is already running.
  await stub.init("arm-once", "Renamed", 120);
  expect(await runInDurableObject(stub, (_i, state) => state.storage.getAlarm())).toBe(armed);
  expect((await stub.fetch("https://pod/p/arm-once")).status).toBe(200);
});

test("a pod past its time is frozen, even before the alarm sweeps it", async () => {
  const podId = "already-over";
  const stub = pod(podId);
  await stub.init(podId, "Over", 15);
  const ada = await speak(stub, podId, "Ada", ["while it was alive"]);

  // Wind past expiry without touching the alarm — an alarm can fire late, and the
  // pod has to be shut for business the moment its time is up, not when it is swept.
  await runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec("UPDATE pod SET expires_at = ?", Date.now() - 1000),
  );

  expect((await stub.fetch(`https://pod/p/${podId}`)).status).toBe(410);
  const upgrade = await stub.fetch(`https://pod/p/${podId}`, {
    headers: { Upgrade: "websocket" },
  });
  expect(upgrade.status).toBe(410);

  // And a socket that was already open cannot write either.
  ada.frames.length = 0;
  ada.ws.send(JSON.stringify({ message: "after the end" }));
  await settle();
  expect(ada.frames.join()).toContain("has expired");
  const stored = await runInDurableObject(stub, (_i, state) =>
    state.storage.sql.exec("SELECT COUNT(*) AS n FROM messages WHERE content = 'after the end'").one().n,
  );
  expect(stored).toBe(0);
});

test("sunset exports every word, then leaves nothing behind", async () => {
  const podId = "sunset-me";
  const stub = pod(podId);
  await stub.init(podId, "Sunset <b>test</b>", 15);

  const ada = await speak(stub, podId, "Ada", ["for the record", `/poll "Lunch?" "Ramen" "Tacos"`]);
  const bob = await speak(stub, podId, "Bob", ["seconded"]);
  bob.ws.send(JSON.stringify({ poll: 1, vote: 0 }));
  await settle();

  expect(await runDurableObjectAlarm(stub)).toBe(true);
  await settle();

  // 1. The pod said goodbye before it closed the socket, and replaced the element
  //    that owns ws-connect so nothing tries to reconnect to a pod that is gone.
  const farewell = ada.frames.at(-1)!;
  expect(farewell).toContain('id="pod"');
  expect(farewell).toContain("has been wiped");
  expect(farewell).not.toContain("ws-connect");

  // 2. The export exists, at the deterministic key, with the whole record in it.
  const object = await env.EXPORTS.get(`exports/${podId}.json`);
  expect(object).not.toBeNull();
  const log = (await object!.json()) as any;

  expect(log.pod.name).toBe("Sunset <b>test</b>"); // stored raw; escaping is a render concern
  expect(log.transcript.map((t: any) => t.content)).toEqual([
    "joined",
    "for the record",
    "Lunch?", // the poll line carries its question, not its row id
    "joined",
    "seconded",
  ]);
  expect(log.participants).toEqual([
    { alias: "Ada", messages: 1 },
    { alias: "Bob", messages: 1 },
  ]);
  expect(log.polls).toEqual([{ question: "Lunch?", options: ["Ramen", "Tacos"], counts: [1, 0] }]);

  // 3. And the pod itself is gone — rows, alarm, all of it.
  const left = await runInDurableObject(stub, async (_i, state) => ({
    pods: state.storage.sql.exec("SELECT COUNT(*) AS n FROM pod").one().n,
    messages: state.storage.sql.exec("SELECT COUNT(*) AS n FROM messages").one().n,
    alarm: await state.storage.getAlarm(),
  }));
  expect(left).toEqual({ pods: 0, messages: 0, alarm: null });
  expect((await stub.fetch(`https://pod/p/${podId}`)).status).toBe(404);
});

test("a retried alarm overwrites nothing and deletes nothing", async () => {
  const podId = "retry-me";
  const stub = pod(podId);
  await stub.init(podId, "Retry", 15);
  await speak(stub, podId, "Ada", ["said once"]);

  await runDurableObjectAlarm(stub);
  const first = await (await env.EXPORTS.get(`exports/${podId}.json`))!.text();

  // Cloudflare retries a failed alarm; re-entering after the nuke must be a no-op.
  await runInDurableObject(stub, (instance) => instance.alarm!());
  const second = await env.EXPORTS.get(`exports/${podId}.json`);
  expect(second).not.toBeNull();
  expect(await second!.text()).toBe(first);
});
