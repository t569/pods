/**
 * The only way user content reaches a Response body. Invariant #4.
 *
 * html`<p>${untrusted}</p>` escapes. Nesting html`` inside html`` does not
 * double-escape, because only an Html instance is trusted to be markup.
 */
export class Html {
  constructor(readonly value: string) {}
  toString() {
    return this.value;
  }
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

function render(value: unknown): string {
  if (value instanceof Html) return value.value;
  if (Array.isArray(value)) return value.map(render).join("");
  // null/undefined/false render as nothing so `cond && html``` works.
  if (value == null || value === false) return "";
  return escape(String(value));
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Html {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Html(out);
}

export const page = (body: Html, init?: ResponseInit) =>
  new Response(body.value, {
    ...init,
    headers: { "content-type": "text/html;charset=utf-8", ...init?.headers },
  });
