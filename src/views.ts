import { html, type Html } from "./html";
import type { Pod } from "./pod";

const layout = (title: string, body: Html) => html`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${title}</title>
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

export const lobby = (pod: Pod) =>
  layout(
    pod.name,
    html`<main class="pod">
      <header>
        <h1>${pod.name}</h1>
        <p class="muted">
          Expires
          <time datetime="${new Date(pod.expires_at).toISOString()}">
            ${new Date(pod.expires_at).toUTCString()}
          </time>
        </p>
      </header>
      <ul id="messages" class="messages"></ul>
    </main>`,
  );
