export const MAX_MESSAGE = 2000;
export const MAX_ALIAS = 24;
export const MAX_NAME = 64;
export const MAX_OPTIONS = 6;
export const MAX_OPTION = 80;
/** Mesh WebRTC degrades past a handful of peers. Say so in the UI, don't melt laptops. */
export const MAX_PEERS = 6;
/** An SDP offer runs a few KB. Anything past this is not a browser talking. */
const MAX_SIGNAL = 16_000;
const SIGNALS = ["offer", "answer", "ice", "bye"] as const;

export type Signal = { kind: (typeof SIGNALS)[number]; to: string; payload: string };

const USAGE = `Usage: /poll "Question" "Option A" "Option B" — up to ${MAX_OPTIONS} options.`;

/** Collapse the whitespace someone pasted in, then cap. Empty means "not a name". */
export const cleanAlias = (raw: unknown) =>
  String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ALIAS);

/** Everything a socket frame can turn into. `null` means "nothing to say, stay quiet";
 *  `error` goes back to the sender alone and is never broadcast. */
export type Parsed =
  | { chat: string }
  | { poll: { question: string; options: string[] } }
  | { vote: { poll: number; option: number } }
  | { signal: Signal }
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

  if (typeof frame.message !== "string") return null;
  const text = frame.message.trim();
  if (!text) return null;
  if (text.length > MAX_MESSAGE) return { error: `Message too long — ${MAX_MESSAGE} characters max.` };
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

/** ponytail: a malformed signal is dropped in silence — no person typed it, so there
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
