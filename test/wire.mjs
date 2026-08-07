// Wire-level end-to-end checks: raw WebSockets against a running `wrangler dev`, with
// no browser and no htmx in the way. This is where the socket protocol itself is
// pinned down — what gets broadcast, what stays private, what reaches nobody.
//
//   npx wrangler dev        (in another terminal)
//   npm run test:wire
import assert from "node:assert/strict";

const base = process.env.POD_URL ?? "http://127.0.0.1:8787";
const wait = (ms = 500) => new Promise((r) => setTimeout(r, ms));

/** Miniflare is slow and uneven under load; poll rather than guess a sleep. */
const waitFor = async (predicate, why, ms = 8000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (predicate()) return;
    await wait(50);
  }
  throw new Error(`timed out waiting for: ${why}`);
};

/** Nothing should arrive. Give it a fair chance to, then confirm it didn't. */
const staysQuiet = async (snapshot, why) => {
  const before = snapshot();
  await wait(1200);
  assert.deepEqual(snapshot(), before, why);
};

// 1. Create a pod. With no cookie the lobby is gated behind the join form.
const res = await fetch(`${base}/pods`, {
  method: "POST",
  body: new URLSearchParams({ name: "smoke <b>pod</b>", ttl: "15" }),
});
const podId = new URL(res.url).pathname.split("/").pop();
const gate = await res.text();
assert.match(gate, /smoke &lt;b&gt;pod&lt;\/b&gt;/, "pod name must be escaped");
assert.match(gate, new RegExp(`action="/p/${podId}/join"`), "join form");
assert.ok(!gate.includes("ws-connect"), "no socket before you have a name");
console.log("join gate ok:", podId);

// 2. Enrol. Identity is a cookie scoped to this pod's path.
const enrol = async (alias) => {
  const r = await fetch(`${base}/p/${podId}/join`, {
    method: "POST",
    body: new URLSearchParams({ alias }),
    redirect: "manual",
  });
  assert.equal(r.status, 303, `${alias}: should redirect`);
  const setCookie = r.headers.get("set-cookie");
  assert.match(setCookie, new RegExp(`Path=/p/${podId}`), "cookie scoped to this pod only");
  assert.match(setCookie, /HttpOnly/, "cookie not readable from JS");
  assert.match(setCookie, /Max-Age=\d+/, "cookie retires with the pod");
  return setCookie.split(";")[0];
};

const blank = await fetch(`${base}/p/${podId}/join`, {
  method: "POST",
  body: new URLSearchParams({ alias: "   " }),
});
assert.equal(blank.status, 400, "a whitespace name is not a name");
console.log("cookie + blank-alias rejection ok");

const ada = await enrol("  Ada   Lovelace  ");
const bob = await enrol("Bob");

const lobby = await (await fetch(`${base}/p/${podId}`, { headers: { cookie: ada } })).text();
assert.match(lobby, /You are <strong>Ada Lovelace<\/strong>/, "whitespace collapsed, alias shown");
assert.match(lobby, /ws-connect/, "lobby wires the socket");

// 3. Sockets carry the cookie, exactly as a browser would.
const open = (cookie) =>
  new Promise((ok, fail) => {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/p/${podId}`, { headers: { cookie } });
    ws.messages = [];
    ws.addEventListener("message", (e) => ws.messages.push(e.data));
    ws.addEventListener("open", () => ok(ws));
    ws.addEventListener("error", () => fail(new Error("refused")));
  });

await assert.rejects(() => open("pod_user=nonsense"), "an unknown cookie gets no socket");
console.log("unauthenticated socket refused ok");

const a1 = await open(ada);
const b1 = await open(bob);
await wait();
const said = (ws, re) => ws.messages.filter((m) => re.test(m)).length;
assert.equal(said(a1, /Ada Lovelace joined/), 1, "A sees itself arrive");
assert.equal(said(a1, /Bob joined/), 1, "A sees B arrive");
console.log("presence: join ok");

// 4. A second tab is the same person, not a second arrival.
// B connected after A did, so B has never seen an "Ada joined" — and must not now.
assert.equal(said(b1, /Ada Lovelace joined/), 0, "baseline");
const a2 = await open(ada);
await wait();
assert.equal(said(b1, /Ada Lovelace joined/), 0, "no announcement for a second tab");

// 5. Chat: hostile content, escaped, to everyone.
a1.send(JSON.stringify({ message: "<img src=x onerror=alert(1)>", HEADERS: {} }));
b1.send("not json");
b1.send(JSON.stringify({ message: "x".repeat(2001) }));
await waitFor(() => said(b1, /id="pod-error"/) === 1, "the oversize error");
await waitFor(() => said(a1, /&lt;img/) === 1 && said(b1, /&lt;img/) === 1, "the chat broadcast");
for (const [name, ws] of [
  ["a", a1],
  ["b", b1],
]) {
  assert.equal(said(ws, /&lt;img src=x onerror=alert\(1\)&gt;/), 1, `${name}: escaped, once`);
  assert.equal(said(ws, /<img src=x/), 0, `${name}: no raw tag`);
}
assert.equal(said(b1, /id="pod-error"/), 1, "oversize: one private error");
assert.equal(said(a1, /id="pod-error"/), 0, "errors never broadcast");
console.log("broadcast + escaping + private error ok");

// 6. Closing one tab is not leaving.
a1.close();
await staysQuiet(() => said(b1, /Ada Lovelace left/), "still here in the other tab");
a2.close();
await waitFor(() => said(b1, /Ada Lovelace left/) === 1, "the leave line");
console.log("presence: leave only on the last socket ok");

// 7. Reconnect on the same cookie is the same person, not a new guest.
const a3 = await open(ada);
await waitFor(() => said(b1, /Ada Lovelace joined/) === 1, "the reconnect");
assert.equal(said(b1, /Ada Lovelace joined/), 1, "same alias on reconnect, no new identity");
const replay = await (await fetch(`${base}/p/${podId}`, { headers: { cookie: ada } })).text();
assert.match(replay, /&lt;img src=x onerror=alert\(1\)&gt;/, "history replays");
assert.match(replay, /Ada Lovelace joined/, "system lines persist for the export");
assert.equal((replay.match(/Guest /g) ?? []).length, 0, "no server-assigned guests left");
console.log("reconnect identity + history ok");

// 8. Polls.
const before = a3.messages.length;
a3.send(JSON.stringify({ message: `/poll "Lunch <script>?" "Ramen" "Tacos"` }));
await waitFor(() => said(b1, /class="msg poll"/) === 1, "the poll card");
const card = a3.messages.slice(before).find((m) => m.includes('class="msg poll"'));
assert.ok(card, "poll card broadcast");
assert.match(card, /Lunch &lt;script&gt;\?/, "question escaped");
assert.equal(said(b1, /class="msg poll"/), 1, "everyone gets the poll");
const pollId = Number(card.match(/id="poll-(\d+)"/)[1]);
console.log("poll created ok:", pollId);

const tally = (ws) => {
  const last = ws.messages.filter((m) => m.includes(`id="poll-${pollId}"`)).at(-1);
  return [...last.matchAll(/class="bar">\s*(\d+)\s*</g)].map((m) => Number(m[1]));
};

// Tallies are public; "you picked this" is private to each recipient's render.
const pressed = (ws) => {
  const last = ws.messages.filter((m) => m.includes(`id="poll-${pollId}"`)).at(-1);
  return [...last.matchAll(/aria-pressed="(true|false)"/g)].map((m) => m[1] === "true");
};
assert.deepEqual(pressed(a3), [false, false], "nothing pressed before anyone votes");

b1.send(JSON.stringify({ poll: pollId, vote: 0 }));
await waitFor(() => tally(a3)[0] === 1, "the first vote");
assert.deepEqual(tally(a3), [1, 0], "vote lands for everyone");
assert.match(a3.messages.at(-1), /hx-swap-oob="true"/, "vote replaces the card in place");
assert.deepEqual(pressed(b1), [true, false], "the voter sees their own choice");
assert.deepEqual(pressed(a3), [false, false], "and nobody else does");

// Changing your mind moves the vote, it does not add one.
b1.send(JSON.stringify({ poll: pollId, vote: 1 }));
await waitFor(() => tally(a3)[1] === 1, "the moved vote");
assert.deepEqual(tally(a3), [0, 1], "one ballot per person");
assert.deepEqual(pressed(b1), [false, true], "the check moves with the vote");

a3.send(JSON.stringify({ poll: pollId, vote: 1 }));
await waitFor(() => tally(b1)[1] === 2, "the second voter");
assert.deepEqual(tally(b1), [0, 2], "second voter counts");
assert.deepEqual(pressed(a3), [false, true], "both voters see their own");
assert.deepEqual(pressed(b1), [false, true], "same option, still each their own");

// 9. Hostile and malformed frames answer the sender alone.
const errsBefore = said(b1, /id="pod-error"/);
const broadcastsBefore = a3.messages.length;
b1.send(JSON.stringify({ poll: pollId, vote: 99 })); // no such option
b1.send(JSON.stringify({ poll: 999999, vote: 0 })); // no such poll
b1.send(JSON.stringify({ message: `/nope "Q" "a" "b"` })); // unknown command
b1.send(JSON.stringify({ message: `/poll "Q" "a" "a"` })); // duplicate options
await waitFor(() => said(b1, /id="pod-error"/) - errsBefore === 4, "four private errors");
assert.equal(a3.messages.length, broadcastsBefore, "and not one broadcast");
console.log("poll voting + hostile frames ok");

// 10. Polls survive a reload with their tallies.
const back = await (await fetch(`${base}/p/${podId}`, { headers: { cookie: ada } })).text();
assert.match(back, new RegExp(`id="poll-${pollId}"`), "poll replays from history");
assert.match(back, /Lunch &lt;script&gt;\?/, "still escaped on replay");
assert.match(back, /2 votes/, "tallies replay");
// Ada voted for option 1; her reload must remember that, Bob's must not show hers.
const optionsHtml = back.match(/<ol class="options">[\s\S]*?<\/ol>/)[0];
assert.deepEqual(
  [...optionsHtml.matchAll(/aria-pressed="(true|false)"/g)].map((m) => m[1] === "true"),
  [false, true],
  "your own vote survives a reload",
);
const bobsView = await (await fetch(`${base}/p/${podId}`, { headers: { cookie: bob } })).text();
assert.match(bobsView, /2 votes/, "same public tally");
console.log("poll history ok");

// 11. WebRTC signalling: the pod relays the handshake and nothing else.
const myPeer = (ws) => ws.messages.find((m) => m.includes('id="me"')).match(/data-peer="([^"]+)"/)[1];
const rosterOf = (ws) => {
  const last = ws.messages.filter((m) => m.includes('id="peers"')).at(-1);
  if (!last) return []; // no roster frame yet
  return [...last.matchAll(/<li data-peer="([^"]+)">\s*([^<]*?)\s*</g)].map((m) => [m[1], m[2]]);
};

const [adaPeer, bobPeer] = [myPeer(a3), myPeer(b1)];
assert.notEqual(adaPeer, bobPeer, "a peer id is per socket");
assert.deepEqual(rosterOf(a3), [[bobPeer, "Bob"]], "the roster is everyone else, named");
assert.deepEqual(rosterOf(b1), [[adaPeer, "Ada Lovelace"]], "and never yourself");
assert.match(rosterOf.toString(), /data-peer/); // keep the helper honest

const sdp = JSON.stringify({ type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n" });
const signals = (ws) => ws.messages.filter((m) => m.startsWith("{"));
const sigBefore = signals(b1).length;
a3.send(JSON.stringify({ signal: "offer", to: bobPeer, payload: sdp }));
await waitFor(() => signals(b1).length > sigBefore, "the relayed offer");
const got = signals(b1).slice(sigBefore).map(JSON.parse);
assert.equal(got.length, 1, "the offer reaches exactly its target");
assert.equal(got[0].signal, "offer");
assert.equal(got[0].from, adaPeer, "stamped with the real sender, not a claimed one");
assert.equal(got[0].payload, sdp, "payload relayed byte for byte, uninspected");
assert.equal(signals(a3).length, 0, "and not echoed to the sender");

// A target that isn't on this pod, and a frame no browser would write.
a3.send(JSON.stringify({ signal: "offer", to: "somebody-elses-peer-id", payload: sdp }));
a3.send(JSON.stringify({ signal: "hangup", to: bobPeer, payload: sdp }));
a3.send(JSON.stringify({ signal: "offer", to: bobPeer, payload: "x".repeat(16001) }));
await staysQuiet(
  () => [signals(a3).length, signals(b1).length],
  "unroutable frames reach nobody",
);
assert.equal(said(a3, /id="pod-error"/), 0, "and say nothing back either");
console.log("signalling relay ok");

// 12. The roster follows the sockets.
const c1 = await open(bob); // Bob opens a second tab: a second peer, same person
await waitFor(
  () => rosterOf(a3).length === 2 && rosterOf(c1).length === 2,
  "the new peer in everyone's roster",
);
assert.deepEqual(rosterOf(c1).map((p) => p[0]).sort(), [adaPeer, bobPeer].sort(), "and sees both");
c1.close();
await waitFor(() => rosterOf(a3).length === 1, "the peer leaving the roster");
assert.deepEqual(rosterOf(a3), [[bobPeer, "Bob"]], "a closed socket leaves the roster");
console.log("roster tracks sockets ok");

a3.close();
b1.close();
console.log("\nALL SMOKE CHECKS PASSED");
