import { expect, test } from "vitest";
import { html } from "../src/html";
import { pollCard } from "../src/views";

test("escapes user content", () => {
  const hostile = `<img src=x onerror="alert('x')">&`;
  expect(html`<p>${hostile}</p>`.value).toBe(
    `<p>&lt;img src=x onerror=&quot;alert(&#39;x&#39;)&quot;&gt;&amp;</p>`,
  );
});

test("escapes inside an attribute", () => {
  expect(html`<a title="${`" onclick="evil()`}">x</a>`.value).toBe(
    `<a title="&quot; onclick=&quot;evil()">x</a>`,
  );
});

test("nested html and arrays pass through unescaped, exactly once", () => {
  const items = ["a", "<b>"].map((s) => html`<li>${s}</li>`);
  expect(html`<ul>${items}</ul>`.value).toBe(`<ul><li>a</li><li>&lt;b&gt;</li></ul>`);
});

test("nullish and false render as nothing", () => {
  expect(html`${null}${undefined}${false}${0}`.value).toBe("0");
});

// Which is a trap for boolean attributes: `aria-pressed="${false}"` would render an
// empty, invalid value rather than "false".
test("a boolean attribute spells its value out", () => {
  const card = pollCard({ id: 1, question: "Q", options: ["a", "b"], counts: [0, 0], mine: 1 });
  expect(card.value).toContain(`aria-pressed="false"`);
  expect(card.value).toContain(`aria-pressed="true"`);
  expect(card.value).not.toContain(`aria-pressed=""`);
});
