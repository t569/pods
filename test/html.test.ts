import { expect, test } from "vitest";
import { html } from "../src/html";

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
