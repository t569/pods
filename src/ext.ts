export const MAX_MESSAGE = 2000;
export const MAX_ALIAS = 24;
export const MAX_NAME = 64;
export const MAX_OPTIONS = 6;
export const MAX_OPTION = 80;
/** ponytail: an attachment is one SQLite value, and a DO row tops out at 2 MB. One
 *  megabyte leaves headroom and needs no chunking â€” split a file across rows if pods
 *  ever have to carry real video. Bytes live in the pod's own database precisely so
 *  `deleteAll()` takes them with everything else. */
export const MAX_FILE = 1_000_000;
export const MAX_FILENAME = 120;
/** Mesh WebRTC degrades past a handful of peers. Say so in the UI, don't melt laptops. */
export const MAX_PEERS = 6;
/** An SDP offer runs a few KB. Anything past this is not a browser talking. */
const MAX_SIGNAL = 16_000;
const SIGNALS = ["offer", "answer", "ice", "bye"] as const;

export type Signal = { kind: (typeof SIGNALS)[number]; to: string; payload: string };

const USAGE = `Usage: /poll "Question" "Option A" "Option B" â€” up to ${MAX_OPTIONS} options.`;

/** Collapse the whitespace someone pasted in, then cap. Empty means "not a name". */
export const cleanAlias = (raw: unknown) =>
  String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ALIAS);

export type FileKind = "image" | "audio" | "video" | "doc";

/** The only content types this pod will ever name in a response. Anything else is
 *  served as opaque bytes to download â€” never as itself, and never as text/html. */
const MIMES: Record<string, FileKind> = {
  "image/png": "image",
  "image/jpeg": "image",
  "image/gif": "image",
  "image/webp": "image",
  "audio/webm": "audio",
  "audio/ogg": "audio",
  "audio/mpeg": "audio",
  "audio/mp4": "audio",
  "audio/wav": "audio",
  "video/mp4": "video",
  "video/webm": "video",
  "video/quicktime": "video",
  "application/pdf": "doc",
  "text/plain": "doc",
};

/** A browser supplies the type; it is a claim, not a fact. Unknown claims collapse to
 *  a download so nothing user-supplied ever gets rendered as a document. */
export const safeMime = (raw: unknown): { mime: string; kind: FileKind } => {
  const mime = String(raw ?? "").split(";")[0].trim().toLowerCase();
  const kind = MIMES[mime];
  return kind ? { mime, kind } : { mime: "application/octet-stream", kind: "doc" };
};

/** A filename is display text and a Content-Disposition value. Strip the separators
 *  and control characters, collapse the rest, cap it. Empty means "call it a file". */
export const cleanFilename = (raw: unknown) =>
  String(raw ?? "")
    .replace(/[\\/\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_FILENAME) || "file";

/** Everything a socket frame can turn into. `null` means "nothing to say, stay quiet";
 *  `error` goes back to the sender alone and is never broadcast. */
/** What the pod's own admins can do, inside their pod. This is not the `/admin` R2
 *  surface — invariant #7 still holds: nothing here reaches another pod. */
export type AdminAction =
  | { kind: "kick" | "promote"; user: string }
  | { kind: "lock"; locked: boolean };

export type Parsed =
  | { chat: string }
  | { poll: { question: string; options: string[] } }
  | { vote: { poll: number; option: number } }
  | { signal: Signal }
  | { typing: true }
  | { admin: AdminAction }
  | { error: string }
  | null;

export function parseIncoming(data: string | ArrayBuffer): Parsed {
  if (typeof data !== "string") return null; // htmx is text-only; binary is not ours
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(data) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!frame || typeof frame !== "object") return null;

  // WebRTC signalling, written by rtc.js rather than by a person.
  if (frame.signal !== undefined) return parseSignal(frame);

  // A vote button sends these two instead of a message.
  if (frame.poll !== undefined || frame.vote !== undefined) return parseVote(frame);

  // The group panel's buttons.
  if (frame.kick !== undefined || frame.promote !== undefined || frame.lock !== undefined)
    return parseAdmin(frame);

  // ponytail: typing is a bare ping — no "stopped" frame, the receiving page clears it
  // on a timer. A frame per keystroke would burn the DO request budget; rtc.js throttles.
  if (frame.typing !== undefined) return { typing: true };

  if (typeof frame.message !== "string") return null;
  const text = frame.message.trim();
  if (!text) return null;
  if (text.length > MAX_MESSAGE) return { error: `Message too long â€” ${MAX_MESSAGE} characters max.` };
  // "//" is how you say a literal slash without invoking anything.
  if (text.startsWith("//")) return { chat: text.slice(1) };
  return text.startsWith("/") ? parseCommand(text) : { chat: text };
}

/** hx-vals arrive as strings. Anything that isn't a whole, non-negative number is a
 *  hand-built frame, not our button. */
function parseVote(frame: Record<string, unknown>): Parsed {
  const poll = Number(frame.poll);
  const option = Number(frame.vote);
  if (!Number.isInteger(poll) || !Number.isInteger(option) || poll < 0 || option < 0)
    return { error: "That vote made no sense." };
  return { vote: { poll, option } };
}

/** A user id is opaque here — whether it names anyone, and whether the sender is
 *  allowed to touch them, is the pod's business, not the parser's. */
function parseAdmin(frame: Record<string, unknown>): Parsed {
  const nonsense = { error: "That request made no sense." };
  for (const kind of ["kick", "promote"] as const) {
    const user = frame[kind];
    if (user === undefined) continue;
    return typeof user === "string" && user && user.length <= 64 ? { admin: { kind, user } } : nonsense;
  }
  const lock = Number(frame.lock);
  if (lock !== 0 && lock !== 1) return nonsense;
  return { admin: { kind: "lock", locked: lock === 1 } };
}

/** ponytail: a malformed signal is dropped in silence â€” no person typed it, so there
 *  is nobody to apologise to, and an HTML error would only clutter their transcript.
 *  The payload is never inspected here; the server must not learn what the peers say. */
function parseSignal(frame: Record<string, unknown>): Parsed {
  const { signal, to, payload } = frame;
  if (!SIGNALS.includes(signal as Signal["kind"])) return null;
  if (typeof to !== "string" || !to || to.length > 64) return null;
  if (typeof payload !== "string" || payload.length > MAX_SIGNAL) return null;
  return { signal: { kind: signal as Signal["kind"], to, payload } };
}

function parseCommand(text: string): Parsed {
  const space = text.indexOf(" ");
  const name = (space === -1 ? text : text.slice(0, space)).toLowerCase();
  if (name !== "/poll") return { error: `Unknown command ${name}. ${USAGE}` };

  const rest = space === -1 ? "" : text.slice(space + 1);
  const args = [...rest.matchAll(/"([^"]*)"/g)].map((m) => m[1].trim());
  // Strip the quoted spans; anything left over means a stray or unbalanced quote.
  if (rest.replace(/"[^"]*"/g, "").trim()) return { error: `Unbalanced quotes. ${USAGE}` };

  const [question, ...options] = args;
  if (!question) return { error: `A poll needs a question. ${USAGE}` };

  const clean = options.filter(Boolean).map((o) => o.slice(0, MAX_OPTION));
  if (clean.length < 2) return { error: `A poll needs at least two options. ${USAGE}` };
  if (clean.length > MAX_OPTIONS) return { error: `That is too many options. ${USAGE}` };
  if (new Set(clean).size !== clean.length) return { error: `Two options are identical. ${USAGE}` };

  return { poll: { question, options: clean } };
}
