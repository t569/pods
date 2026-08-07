export const MAX_MESSAGE = 2000;
export const MAX_ALIAS = 24;

/** Collapse the whitespace someone pasted in, then cap. Empty means "not a name". */
export const cleanAlias = (raw: unknown) =>
  String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ALIAS);

/** What htmx `ws-send` puts on the wire: the form's fields plus a HEADERS blob.
 *  `null` means "nothing to say, stay quiet" — only a real problem gets a reply. */
export type Parsed = { ok: string } | { error: string } | null;

export function parseIncoming(data: string | ArrayBuffer): Parsed {
  if (typeof data !== "string") return null; // htmx is text-only; binary is not ours
  let message: unknown;
  try {
    message = (JSON.parse(data) as Record<string, unknown>)?.message;
  } catch {
    return null;
  }
  if (typeof message !== "string") return null;
  const ok = message.trim();
  if (!ok) return null;
  if (ok.length > MAX_MESSAGE) return { error: `Message too long — ${MAX_MESSAGE} characters max.` };
  return { ok };
}
