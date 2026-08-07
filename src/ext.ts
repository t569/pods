export const MAX_MESSAGE = 2000;
export const MAX_ALIAS = 24;
export const MAX_OPTIONS = 6;
export const MAX_OPTION = 80;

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
