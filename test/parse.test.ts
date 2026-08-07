import { expect, test } from "vitest";
import { cleanAlias, parseIncoming } from "../src/ext";

test("takes the message field from an htmx ws-send payload", () => {
  expect(parseIncoming(`{"message":"  hi  ","HEADERS":{}}`)).toEqual({ ok: "hi" });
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
  expect(parseIncoming(JSON.stringify({ message: "x".repeat(2000) }))).toHaveProperty("ok");
});
