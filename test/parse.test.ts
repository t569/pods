import { expect, test } from "vitest";
import { cleanAlias, parseIncoming } from "../src/ext";

test("takes the message field from an htmx ws-send payload", () => {
  expect(parseIncoming(`{"message":"  hi  ","HEADERS":{}}`)).toEqual({ chat: "hi" });
});

test("parses a poll command", () => {
  expect(parseIncoming(JSON.stringify({ message: `/poll "Lunch?" "Ramen" "Tacos"` }))).toEqual({
    poll: { question: "Lunch?", options: ["Ramen", "Tacos"] },
  });
  // Case-insensitive, and a leading "//" is an escape hatch for a literal slash.
  expect(parseIncoming(JSON.stringify({ message: `/POLL "Q" "a" "b"` }))).toHaveProperty("poll");
  expect(parseIncoming(JSON.stringify({ message: "//poll is a command" }))).toEqual({
    chat: "/poll is a command",
  });
});

test("a bad command answers the sender instead of the pod", () => {
  const bad = (message: string) => parseIncoming(JSON.stringify({ message }));
  for (const message of [
    "/poll",
    "/poll ", // no args
    `/poll "Q"`, // no options
    `/poll "Q" "only one"`,
    `/poll "Q" "a" "b" "c" "d" "e" "f" "g"`, // over the cap
    `/poll "Q" "same" "same"`, // duplicates make the tally meaningless
    `/poll "Q" "a" "b`, // unbalanced quote
    `/poll Q a b`, // no quotes at all
    `/nope "Q" "a" "b"`, // unknown command
    "/",
  ])
    expect(bad(message), message).toHaveProperty("error");
});

test("parses a signalling frame without looking inside the payload", () => {
  const sdp = JSON.stringify({ type: "offer", sdp: "v=0..." });
  expect(parseIncoming(JSON.stringify({ signal: "offer", to: "peer-1", payload: sdp }))).toEqual({
    signal: { kind: "offer", to: "peer-1", payload: sdp },
  });
});

test("drops a malformed signal in silence — no person wrote it", () => {
  for (const frame of [
    { signal: "hangup", to: "p", payload: "{}" }, // not a kind we relay
    { signal: "offer", to: "", payload: "{}" }, // no target
    { signal: "offer", to: "p" }, // no payload
    { signal: "offer", to: "p", payload: 12 }, // payload must be opaque text
    { signal: "offer", to: "p", payload: "x".repeat(16_001) }, // not a browser talking
    { signal: "offer", to: "p".repeat(65), payload: "{}" },
  ])
    expect(parseIncoming(JSON.stringify(frame)), JSON.stringify(frame).slice(0, 60)).toBeNull();
});

test("parses a vote, and rejects a hand-built one", () => {
  expect(parseIncoming(`{"poll":"3","vote":"1"}`)).toEqual({ vote: { poll: 3, option: 1 } });
  for (const frame of [`{"poll":"x","vote":"1"}`, `{"poll":"3","vote":"-1"}`, `{"poll":"3","vote":"1.5"}`])
    expect(parseIncoming(frame), frame).toHaveProperty("error");
});

test("stays quiet on anything that isn't a message", () => {
  for (const junk of [
    new ArrayBuffer(8), // binary
    "not json",
    "null",
    `"a string"`,
    `{"HEADERS":{}}`, // field missing
    `{"message":42}`, // wrong type
    `{"message":"   "}`, // whitespace only
  ])
    expect(parseIncoming(junk)).toBeNull();
});

test("an alias is collapsed, capped, and empty when it is only whitespace", () => {
  expect(cleanAlias("  Ada \n  Lovelace ")).toBe("Ada Lovelace");
  expect(cleanAlias(" \t\n ")).toBe("");
  expect(cleanAlias(null)).toBe("");
  expect(cleanAlias("z".repeat(99))).toHaveLength(24);
});

test("rejects an oversized message back to the sender", () => {
  const parsed = parseIncoming(JSON.stringify({ message: "x".repeat(2001) }));
  expect(parsed).toHaveProperty("error");
  // 2000 exactly still passes.
  expect(parseIncoming(JSON.stringify({ message: "x".repeat(2000) }))).toHaveProperty("chat");
});
