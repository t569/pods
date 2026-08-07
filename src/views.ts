import { MAX_ALIAS, MAX_MESSAGE } from "./ext";
import { html, type Html } from "./html";
import type { Pod } from "./pod";

export type Message = {
  id: number;
  alias: string;
  content: string;
  /** 'chat' is what a user typed. 'system' is what the pod says about them. */
  type: string;
  created_at: number;
};

export const layout = (title: string, body: Html) => html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <!-- Inline, so the browser never asks for /favicon.ico and never gets a 404. -->
    <link
      rel="icon"
      href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='7' fill='%23e0a640'/></svg>"
    />
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    ${body}
  </body>
</html>`;

export const createPage = (ttlChoices: number[]) =>
  layout(
    "Ephemeral Pods",
    html`<main class="centered">
      <h1>⏳ Ephemeral Pods</h1>
      <p class="muted">A pod exists for as long as you give it. Then it is gone.</p>
      <form method="post" action="/pods">
        <label for="name">Pod name</label>
        <input id="name" name="name" maxlength="64" placeholder="Untitled pod" autofocus />
        <label for="ttl">Lifetime</label>
        <select id="ttl" name="ttl">
          ${ttlChoices.map((m) => html`<option value="${m}">${m} minutes</option>`)}
        </select>
        <button type="submit">Open pod</button>
      </form>
    </main>`,
  );

/** A bubble and the fragment that appends it share this one template — change the
 *  outer element or the id and both the initial render and the swap move together. */
export const bubble = (m: Message) =>
  m.type === "system"
    ? html`<li class="msg system">${m.alias} ${m.content}</li>`
    : html`<li class="msg">
        <span class="who">${m.alias}</span>
        <span class="what">${m.content}</span>
        <time datetime="${new Date(m.created_at).toISOString()}">
          ${new Date(m.created_at).toISOString().slice(11, 16)}
        </time>
      </li>`;

export type PollView = {
  id: number;
  question: string;
  options: string[];
  counts: number[];
  /** The viewer's own choice, if they have one. The tallies are public; this is not. */
  mine?: number;
};

/** `aria-pressed` spells its boolean out: html`` renders `false` as nothing (so that
 *  `cond && html``` works), which on a boolean attribute would leave `aria-pressed=""`. */
const pollBody = (p: PollView) => {
  const total = p.counts.reduce((a, b) => a + b, 0);
  return html`<p class="q">${p.question}</p>
    <ol class="options">
      ${p.options.map(
        (label, i) => html`<li style="--pct: ${total ? Math.round((p.counts[i] / total) * 100) : 0}%">
          <button
            ws-send
            hx-vals='{"poll": ${p.id}, "vote": ${i}}'
            aria-pressed="${p.mine === i ? "true" : "false"}"
          >
            ${label}
          </button>
          <span class="bar">${p.counts[i]}</span>
        </li>`,
      )}
    </ol>
    <p class="muted">${total} ${total === 1 ? "vote" : "votes"}</p>`;
};

/** Appended on creation. */
export const pollCard = (p: PollView) =>
  html`<li class="msg poll" id="poll-${p.id}">${pollBody(p)}</li>`;

/** Replaces the card above on every vote — same element, same id, so the two must
 *  change together. */
export const pollUpdate = (p: PollView) =>
  html`<li class="msg poll" id="poll-${p.id}" hx-swap-oob="true">${pollBody(p)}</li>`;

/** The one way anything reaches the message list. */
export const append = (item: Html) =>
  html`<ul id="messages" hx-swap-oob="beforeend">
    ${item}
  </ul>`;

/** Sent once per socket, on connect: which endpoint of the mesh this tab is. rtc.js
 *  compares it against a peer id to decide which end places the call. */
export const meFragment = (peer: string) =>
  html`<span id="me" hx-swap-oob="true" data-peer="${peer}" hidden></span>`;

/** Everyone else on this pod's socket list. `data-full` means the mesh is at its
 *  ceiling — say so rather than letting six laptops try to encode for each other. */
export const peerList = (peers: { peer: string; alias: string }[], full: boolean) =>
  html`<ul id="peers" hx-swap-oob="true" class="peers" data-full="${full ? "true" : "false"}">
    ${peers.map((p) => html`<li data-peer="${p.peer}">${p.alias}</li>`)}
  </ul>`;

/** The last thing a pod ever says. It replaces the element that owns `ws-connect`,
 *  so htmx has nothing left to reconnect to once the socket closes. */
export const sunsetNotice = (pod: Pod) =>
  html`<main id="pod" hx-swap-oob="true" class="centered">
    <h1>${pod.name}</h1>
    <p class="muted">This pod has ended. Everything in it has been wiped.</p>
  </main>`;

/** Private, to the offending sender only. Never broadcast. */
export const errorFragment = (text: string) =>
  html`<p id="pod-error" class="error" hx-swap-oob="true">${text}</p>`;

/** Shown until the visitor has an identity. The alias is per-pod and lives in a
 *  cookie scoped to this pod's path — nothing links you across pods. */
export const joinPage = (pod: Pod, error?: string) =>
  layout(
    pod.name,
    html`<main class="centered">
      <h1>${pod.name}</h1>
      <p class="muted">
        Ends
        <time datetime="${new Date(pod.expires_at).toISOString()}">
          ${new Date(pod.expires_at).toUTCString()}
        </time>
      </p>
      <form method="post" action="/p/${pod.id}/join">
        <label for="alias">Your name in this pod</label>
        <input
          id="alias"
          name="alias"
          maxlength="${MAX_ALIAS}"
          placeholder="Anything you like"
          autocomplete="off"
          required
          autofocus
        />
        <p class="error">${error}</p>
        <button type="submit">Enter pod</button>
      </form>
    </main>`,
  );

/** History arrives pre-rendered because a slot can be a bubble or a poll card. */
export const lobby = (pod: Pod, you: string, history: Html[]) =>
  layout(
    pod.name,
    html`<main id="pod" class="pod" hx-ext="ws" ws-connect="/p/${pod.id}">
      <header>
        <h1>${pod.name}</h1>
        <p class="muted">
          You are <strong>${you}</strong> here · Expires
          <time datetime="${new Date(pod.expires_at).toISOString()}">
            ${new Date(pod.expires_at).toUTCString()}
          </time>
        </p>
      </header>
      <section class="video" aria-label="Video">
        <div class="video-bar">
          <button id="video-join" type="button">Start video</button>
          <button id="video-mic" type="button" hidden aria-pressed="false">Mute</button>
          <button id="video-cam" type="button" hidden aria-pressed="false">Camera off</button>
          <span id="video-note" class="muted" role="status"></span>
        </div>
        <div id="tiles" class="tiles"></div>
      </section>
      <span id="me" hidden></span>
      <details class="who-list">
        <summary class="muted">Connected</summary>
        <ul id="peers" class="peers" data-full="false"></ul>
      </details>
      <ul id="messages" class="messages">
        ${history}
      </ul>
      <p id="pod-error" class="error"></p>
      <!-- No hx-on:: anywhere: htmx compiles those with new Function, which would
           force 'unsafe-eval' into the CSP. rtc.js binds these instead. -->
      <form id="composer" ws-send>
        <input
          name="message"
          maxlength="${MAX_MESSAGE}"
          placeholder="Say something"
          aria-label="Message"
          autocomplete="off"
          required
          autofocus
        />
        <button type="submit">Send</button>
      </form>
      <p class="muted hint">Try <code>/poll "Lunch?" "Ramen" "Tacos"</code></p>
      <script src="/htmx.min.js"></script>
      <script src="/ws.min.js"></script>
      <script src="/rtc.js" defer></script>
    </main>`,
  );
