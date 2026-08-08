import { MAX_ALIAS, MAX_MESSAGE, safeMime } from "./ext";
import { html, type Html } from "./html";
import type { Pod } from "./pod";

export type Message = {
  id: number;
  user_id: string;
  alias: string;
  content: string;
  /** 'chat' is what a user typed. 'system' is what the pod says about them.
   *  'poll' and 'file' put the id, or the filename, in `content`. */
  type: string;
  created_at: number;
  /** Set on 'file' rows only, from the files table — the bytes stay behind. */
  mime?: string | null;
  size?: number | null;
};

/** Someone in this pod, as the group panel sees them. */
export type Member = { id: string; alias: string; is_admin: number; online: boolean };

export const layout = (title: string, body: Html) => html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
    <!-- Inline, so the browser never asks for /favicon.ico and never gets a 404. -->
    <link
      rel="icon"
      href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'><circle cx='8' cy='8' r='7' fill='%2300a884'/></svg>"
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
      <p class="eyebrow">Ephemeral pods</p>
      <h1>A room with a fuse.</h1>
      <p class="muted">
        Chat, call, share files. When the time is up the pod is wiped — the messages, the
        files, the lot.
      </p>
      <div class="fuse" aria-hidden="true"><i></i></div>
      <form method="post" action="/pods">
        <label for="name">Pod name</label>
        <input id="name" name="name" maxlength="64" placeholder="Untitled pod" autofocus />
        <label for="ttl">Lifetime</label>
        <select id="ttl" name="ttl">
          ${ttlChoices.map((m) => html`<option value="${m}">${m} minutes</option>`)}
        </select>
        <button type="submit">Open the pod</button>
      </form>
    </main>`,
  );

/** Everyone in a pod speaks in their own colour: the disc, the name and the edge of
 *  every bubble come off this one number, hashed from the name so the same person is
 *  the same colour for everybody — and no colour is ever stored. */
export const hueOf = (name: string) => {
  let hash = 0;
  for (const c of name) hash = (hash * 31 + c.codePointAt(0)!) >>> 0;
  // 45°–315°, skipping the reds: this palette already speaks red, for the pod's last
  // minutes and for anything that went wrong. Nobody's name should say that.
  return (hash % 270) + 45;
};

export const avatar = (name: string, extra = "") => {
  const letters = [...name.trim()];
  const initials = (letters.filter((c, i) => i === 0 || letters[i - 1] === " ").join("") || "?")
    .slice(0, 2)
    .toUpperCase();
  return html`<span class="avatar ${extra}" style="--hue: ${hueOf(name)}" aria-hidden="true">${initials}</span>`;
};

/** A message that is nothing but emoji is drawn big and bare, no bubble. */
const EMOJI_ONLY = /^[\p{Extended_Pictographic}\p{Emoji_Component}\s]{1,12}$/u;
const isEmoji = (text: string) =>
  EMOJI_ONLY.test(text) && /\p{Extended_Pictographic}/u.test(text);

const size = (bytes: number) =>
  bytes < 1000 ? `${bytes} B` : `${Math.round(bytes / 100) / 10} KB`;

/** UTC, because the server has no idea where the reader is. rtc.js rewrites every
 *  `<time>` in the pod to the reader's own clock once it loads; this is what stands
 *  in until then, and what a reader without scripts keeps. */
const clock = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/** Attachments are served by the pod itself, behind the same cookie as the chat. */
const attachment = (m: Message, podId: string) => {
  const href = `/p/${podId}/a/${m.id}`;
  const { kind } = safeMime(m.mime);
  if (kind === "image")
    return html`<a class="file image" href="${href}" target="_blank" rel="noopener">
      <img src="${href}" alt="${m.content}" loading="lazy" />
    </a>`;
  if (kind === "audio")
    return html`<span class="file voice">
      <audio controls preload="metadata" src="${href}"></audio>
      <span class="size">${m.content} · ${size(m.size ?? 0)}</span>
    </span>`;
  if (kind === "video")
    return html`<span class="file"><video controls preload="metadata" src="${href}"></video></span>`;
  return html`<a class="file doc" href="${href}" download="${m.content}">
    <span class="doc-icon" aria-hidden="true">📄</span>
    <span class="doc-meta">
      <span class="doc-name">${m.content}</span>
      <span class="size">${size(m.size ?? 0)}</span>
    </span>
  </a>`;
};

/** A bubble and the fragment that appends it share this one template — change the
 *  outer element or the id and both the initial render and the swap move together.
 *  `mine` is per recipient: your own lines sit on the right without their avatar. */
export const bubble = (m: Message, mine: boolean, podId: string) => {
  if (m.type === "system")
    return html`<li class="msg system"><span>${m.alias} ${m.content}</span></li>`;
  const stamp = new Date(m.created_at);
  // The hue rides on the whole line, so the disc, the name and the bubble edge agree.
  return html`<li class="msg ${mine ? "mine" : "theirs"}" style="--hue: ${hueOf(m.alias)}">
    ${!mine && avatar(m.alias)}
    <div class="bubble ${m.type === "chat" && isEmoji(m.content) ? "jumbo" : ""}">
      ${!mine && html`<span class="who">${m.alias}</span>`}
      ${m.type === "file"
        ? attachment(m, podId)
        : html`<span class="what">${m.content}</span>`}
      <time datetime="${stamp.toISOString()}">${stamp.toISOString().slice(11, 16)}</time>
    </div>
  </li>`;
};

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
    <p class="muted sub">Select one</p>
    <ol class="options">
      ${p.options.map(
        (label, i) => html`<li style="--pct: ${total ? Math.round((p.counts[i] / total) * 100) : 0}%">
          <button
            ws-send
            hx-vals='{"poll": ${p.id}, "vote": ${i}}'
            aria-pressed="${p.mine === i ? "true" : "false"}"
          >
            <span class="tick" aria-hidden="true"></span>
            <span class="label">${label}</span>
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

/** ponytail: one name at a time — the last typist wins, and rtc.js blanks the line on
 *  a timer. Counting concurrent typists would need per-socket state and a second timer
 *  for something nobody reads for more than a second. */
export const typingNote = (alias?: string) =>
  html`<p id="typing" class="typing" hx-swap-oob="true" role="status">${alias &&
  html`<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span> ${alias} is typing…`}</p>`;

/** The group panel, rendered per viewer: only an admin is shown the buttons, and the
 *  server checks again anyway when one is pressed. */
export const memberList = (members: Member[], viewer: Member | undefined, locked: boolean) =>
  html`<div id="members" hx-swap-oob="true" class="members">
    <ul>
      ${members.map(
        (m) => html`<li>
          ${avatar(m.alias, m.online ? "on" : "off")}
          <span class="name">${m.alias}${m.id === viewer?.id && html` <span class="muted">(you)</span>`}</span>
          ${m.is_admin ? html`<span class="tag">admin</span>` : html`<span class="fine">${m.online ? "here" : "away"}</span>`}
          ${!!viewer?.is_admin &&
          m.id !== viewer.id &&
          html`<span class="row-actions">
            ${!m.is_admin &&
            html`<button class="link" ws-send hx-vals='{"promote": "${m.id}"}'>Make admin</button>
              <button class="link danger-link" ws-send hx-vals='{"kick": "${m.id}"}'>Remove</button>`}
          </span>`}
        </li>`,
      )}
    </ul>
    <p class="fine">${locked ? "Locked — only admins can send." : "Everyone can send."}</p>
    ${!!viewer?.is_admin &&
    html`<button class="lock" ws-send hx-vals='{"lock": ${locked ? 0 : 1}}'>
      ${locked ? "Unlock for everyone" : "Lock to admins"}
    </button>`}
  </div>`;

/** Sent once per socket, on connect: which endpoint of the mesh this tab is. rtc.js
 *  compares it against a peer id to decide which end places the call. */
export const meFragment = (peer: string) =>
  html`<span id="me" hx-swap-oob="true" data-peer="${peer}" hidden></span>`;

/** Everyone else on this pod's socket list — endpoints, not people, so rtc.js reads it
 *  and nobody else does. `data-full` means the mesh is at its ceiling; the video bar
 *  says so when someone tries. Who is *here* is the group panel's job. */
export const peerList = (peers: { peer: string; alias: string }[], full: boolean) =>
  html`<ul id="peers" hx-swap-oob="true" class="peers" data-full="${full ? "true" : "false"}" hidden>
    ${peers.map((p) => html`<li data-peer="${p.peer}">${p.alias}</li>`)}
  </ul>`;

/** The last thing a pod ever says. It replaces the element that owns `ws-connect`,
 *  so htmx has nothing left to reconnect to once the socket closes. */
export const sunsetNotice = (pod: Pod) =>
  html`<main id="pod" hx-swap-oob="true" class="centered">
    <h1>${pod.name}</h1>
    <p class="muted">This pod has ended. Everything in it has been wiped.</p>
  </main>`;

/** Same shape, one person. Sent just before their socket is closed. */
export const removedNotice = (pod: Pod) =>
  html`<main id="pod" hx-swap-oob="true" class="centered">
    <h1>${pod.name}</h1>
    <p class="muted">An admin removed you from this pod.</p>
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
      <p class="eyebrow">Ends <time datetime="${new Date(pod.expires_at).toISOString()}">${clock(pod.expires_at)}</time></p>
      <h1>${pod.name}</h1>
      <p class="muted">Pick a name for this pod. It is used here and nowhere else.</p>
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

// ponytail: a fixed strip, not a full emoji keyboard. The OS picker is one shortcut
// away and ships every emoji; this is the dozen people actually reach for.
const EMOJI = ["👍", "❤️", "😂", "🎉", "🙏", "😅", "🔥", "👀", "😍", "😭", "🤔", "✅", "🙌", "💯"];

/** History arrives pre-rendered because a slot can be a bubble, a poll or a file.
 *
 *  `--span` and `--burn` are the whole clock: the pod's full lifetime, and how much of
 *  it has already gone as a negative delay. CSS resumes the drain from there — no
 *  ticking script, and a reload lands back at the right place. */
export const lobby = (pod: Pod, you: string, history: Html[]) => {
  const span = Math.max(1, Math.round((pod.expires_at - pod.created_at) / 1000));
  const burn = Math.max(0, Math.round((Date.now() - pod.created_at) / 1000));
  return layout(
    pod.name,
    html`<main
      id="pod"
      class="pod"
      style="--span: ${span}s; --burn: -${burn}s"
      hx-ext="ws"
      ws-connect="/p/${pod.id}"
    >
      <header class="topbar">
        ${avatar(pod.name)}
        <div class="topbar-text">
          <h1>${pod.name}</h1>
          <p class="line">
            <strong>${you}</strong><span class="sep">·</span>ends
            <time datetime="${new Date(pod.expires_at).toISOString()}">${clock(pod.expires_at)}</time>
          </p>
        </div>
        <button id="invite" type="button" class="pill" title="Copy the link to this pod">
          Invite
        </button>
      </header>
      <div class="lifeline" aria-hidden="true"><i></i></div>
      <p id="invite-note" class="note" role="status"></p>
      <details id="group" class="panel">
        <summary>Who's here</summary>
        <div id="members" class="members"></div>
        <p class="fine">Anyone with the link can join until this pod ends.</p>
      </details>
      <section class="video" aria-label="Video">
        <div class="video-bar">
          <button id="video-join" type="button">Start video</button>
          <button id="video-mic" type="button" hidden aria-pressed="false" aria-label="Mute">
            🎤
          </button>
          <button id="video-cam" type="button" hidden aria-pressed="false" aria-label="Camera off">
            📹
          </button>
          <span id="video-note" class="muted" role="status"></span>
        </div>
        <div id="tiles" class="tiles"></div>
      </section>
      <span id="me" hidden></span>
      <!-- Endpoints for the mesh, read by rtc.js. Who is here is the panel above. -->
      <ul id="peers" class="peers" data-full="false" hidden></ul>
      <ul id="messages" class="messages">
        ${history}
      </ul>
      <p id="typing" class="typing" role="status"></p>
      <p id="pod-error" class="error"></p>
      <!-- No hx-on:: anywhere: htmx compiles those with new Function, which would
           force 'unsafe-eval' into the CSP. rtc.js binds these instead. -->
      <form id="composer" ws-send>
        <details id="emoji" class="emoji">
          <summary title="Emoji">🙂</summary>
          <div class="emoji-grid">
            ${EMOJI.map(
              (e) => html`<button type="button" class="emoji-key" data-emoji="${e}">${e}</button>`,
            )}
          </div>
        </details>
        <button id="attach" type="button" class="icon" title="Attach a file">📎</button>
        <input
          name="message"
          maxlength="${MAX_MESSAGE}"
          placeholder="Say something"
          aria-label="Message"
          autocomplete="off"
          required
          autofocus
        />
        <button id="voice" type="button" class="icon" title="Record a voice note" aria-pressed="false">
          🎙️
        </button>
        <button type="submit" class="send" aria-label="Send" title="Send">↑</button>
      </form>
      <!-- Outside the form on purpose: it is opened by #attach, and a second input
           inside #composer would ride along with every ws-send. -->
      <input type="file" id="file" hidden />
      <p class="fine hint">Start a poll with <code>/poll "Lunch?" "Ramen" "Tacos"</code></p>
      <script src="/htmx.min.js"></script>
      <script src="/ws.min.js"></script>
      <script src="/rtc.js" defer></script>
    </main>`,
  );
};
