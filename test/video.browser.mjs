// The half no unit test can reach: real browsers, real htmx, real RTCPeerConnection.
//
//   npx wrangler dev          (in another terminal)
//   npm run test:video
//
// Chrome fakes the camera, so two tabs really do negotiate and really do carry
// frames between each other — the pod only ever sees the handshake.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.POD_URL ?? "http://127.0.0.1:8787";

try {
  await fetch(base);
} catch {
  console.error(`No pod server at ${base}. Start one with: npx wrangler dev`);
  process.exit(1);
}

const browser = await chromium.launch({
  channel: "chrome", // use the installed browser rather than downloading one
  args: [
    "--use-fake-device-for-media-stream", // a synthetic camera and microphone
    "--use-fake-ui-for-media-stream", // and no permission dialog to click
    "--autoplay-policy=no-user-gesture-required",
  ],
});

const res = await fetch(`${base}/pods`, {
  method: "POST",
  body: new URLSearchParams({ name: "browser check", ttl: "15" }),
});
const podId = new URL(res.url).pathname.split("/").pop();

/** A tab is a person: its own context, so its own cookie jar. */
async function tab(alias) {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`${alias}: ${e}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${alias}: ${m.text()}`));
  page.on("response", (r) => r.status() >= 400 && errors.push(`${alias}: ${r.status()} ${r.url()}`));

  await page.goto(`${base}/p/${podId}`);
  await page.fill("#alias", alias);
  await page.click("button[type=submit]");
  await page.waitForSelector("#composer");
  return { page, errors, alias };
}

const tiles = (page) => page.locator("#tiles video");
const send = async (page, text) => {
  await page.fill("#composer input", text);
  await page.press("#composer input", "Enter");
};

const ada = await tab("Ada");
const bob = await tab("Bob");
console.log("two tabs joined");

// 1. The socket is live in a real browser: each tab sees the other as a peer.
for (const { page, alias } of [ada, bob])
  await page
    .waitForFunction(() => document.querySelectorAll("#peers li").length === 1)
    .catch(() => assert.fail(`${alias} never saw the other peer`));
assert.equal(await ada.page.locator("#peers li").first().textContent(), "Bob");

// 2. Chat: htmx swaps the broadcast fragment into the list.
await send(ada.page, "hello from a browser");
await bob.page.waitForSelector("#messages .msg:has-text('hello from a browser')");
assert.equal(await bob.page.locator("#composer input").inputValue(), "", "composer resets");
console.log("chat over htmx ok");

// 3. Polls: hx-vals on a ws-send button, and an OOB swap that rewires the new buttons.
await send(ada.page, `/poll "Lunch?" "Ramen" "Tacos"`);
for (const { page } of [ada, bob]) await page.waitForSelector(".poll");

await bob.page.locator(".poll button", { hasText: "Ramen" }).click();
await ada.page.waitForFunction(() => document.querySelector(".poll .bar")?.textContent.trim() === "1");
assert.equal(
  await bob.page.locator(".poll button", { hasText: "Ramen" }).getAttribute("aria-pressed"),
  "true",
  "the voter sees their own choice",
);
assert.equal(
  await ada.page.locator(".poll button", { hasText: "Ramen" }).getAttribute("aria-pressed"),
  "false",
  "and nobody else does",
);

// A vote from a card that arrived by OOB swap — the swapped buttons must be live too.
await ada.page.locator(".poll button", { hasText: "Tacos" }).click();
await bob.page.waitForFunction(() => document.querySelector(".poll")?.textContent.includes("2 votes"));
console.log("poll voting in a browser ok");

// 3b. Typing: a throttled ping from one composer, a named line on the other page.
await ada.page.type("#composer input", "half a thought");
await bob.page
  .waitForFunction(() => document.querySelector("#typing")?.textContent.includes("Ada is typing"))
  .catch(() => assert.fail("Bob never saw Ada typing"));
assert.equal(await ada.page.locator("#typing").textContent(), "", "and never about yourself");
// Nothing sends a "stopped" frame; the line ages out on the receiving page.
await bob.page
  .waitForFunction(() => document.querySelector("#typing")?.textContent.trim() === "", null, {
    timeout: 8000,
  })
  .catch(() => assert.fail("the typing line never cleared"));
console.log("typing indicator ok");

// 3c. The emoji strip writes into the composer — a real listener, no hx-on::.
await ada.page.fill("#composer input", "");
await ada.page.click("#emoji summary");
await ada.page.click('.emoji-key[data-emoji="🎉"]');
assert.equal(await ada.page.locator("#composer input").inputValue(), "🎉");
await ada.page.press("#composer input", "Enter");
await bob.page.waitForSelector(".bubble.jumbo:has-text('🎉')");
console.log("emoji strip + jumbo render ok");

// 3d. An attachment goes over HTTP and comes back as a bubble on both pages.
await ada.page.setInputFiles("#file", {
  name: "note.txt",
  mimeType: "text/plain",
  buffer: Buffer.from("attached from a browser"),
});
for (const { page, alias } of [ada, bob])
  await page
    .waitForSelector("#messages .file.doc:has-text('note.txt')", { timeout: 10_000 })
    .catch(() => assert.fail(`${alias} never saw the attachment`));
const href = await ada.page.locator("#messages .file.doc").first().getAttribute("href");
const fetched = await ada.page.request.get(new URL(href, base).toString());
assert.equal(await fetched.text(), "attached from a browser", "and it downloads");
console.log("attachment upload + download ok");

// 3e. A voice note: MediaRecorder against the fake microphone, then the same upload.
await ada.page.click("#voice");
assert.equal(await ada.page.locator("#voice").getAttribute("aria-pressed"), "true", "recording");
await ada.page.waitForTimeout(1200);
await ada.page.click("#voice");
for (const { page, alias } of [ada, bob])
  await page
    .waitForSelector("#messages .file.voice audio", { timeout: 10_000 })
    .catch(() => assert.fail(`${alias} never saw the voice note`));
assert.equal(await ada.page.locator("#voice").getAttribute("aria-pressed"), "false", "stopped");
console.log("voice note ok");

// 4. Video: two peers, a real offer/answer, and frames arriving from the other end.
for (const { page } of [ada, bob]) await page.click("#video-join");

for (const { page, alias } of [ada, bob]) {
  await page
    .waitForFunction(
      () => {
        const remote = document.querySelector('#tiles video:not([data-peer="me"])');
        return remote && remote.videoWidth > 0 && remote.readyState >= 2;
      },
      null,
      { timeout: 30_000 },
    )
    .catch(() => assert.fail(`${alias} never received a frame from the other peer`));
  assert.equal(await tiles(page).count(), 2, `${alias}: their own tile and one peer`);
}
console.log("peer-to-peer video ok");

// 5. Muting is local: the icon says so and nothing renegotiates.
await ada.page.click("#video-mic");
assert.equal(await ada.page.locator("#video-mic").getAttribute("aria-pressed"), "true");
assert.equal(await ada.page.locator("#video-mic").textContent(), "🔇");
assert.equal(
  await ada.page.locator("#video-mic").getAttribute("aria-label"),
  "Unmute",
  "the label says what pressing it would do",
);
assert.equal(await bob.page.locator("#tiles video").count(), 2, "the peer keeps its tile");

// 6. Leaving tears down both ends.
await ada.page.click("#video-join");
assert.equal(await tiles(ada.page).count(), 0, "no tiles left behind");
await bob.page
  .waitForFunction(() => document.querySelectorAll("#tiles video").length === 1)
  .catch(() => assert.fail("Bob kept a tile for a peer that left"));
console.log("leave tears down both ends ok");

// 7. The group panel: buttons that arrived by OOB swap still send, and only Ada —
//    the first person in — is given any.
for (const { page } of [ada, bob]) await page.click(".panel > summary");
assert.equal(await bob.page.locator('#members button:has-text("Remove")').count(), 0, "not an admin");
await ada.page.click('#members button:has-text("Remove")');
await bob.page
  .waitForFunction(() => document.body.textContent.includes("removed you"))
  .catch(() => assert.fail("Bob was not told he had been removed"));
await ada.page.waitForSelector("#messages .msg.system:has-text('removed Bob')");
console.log("group admin: remove ok");

const errors = [...ada.errors, ...bob.errors];
assert.deepEqual(errors, [], "no page errors");

await browser.close();
console.log("\nALL BROWSER CHECKS PASSED");
