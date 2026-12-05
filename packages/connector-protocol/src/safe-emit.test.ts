// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { emitToStdout, JsonlLineReader, stringifyForJsonl } from "./safe-emit.ts";

function heldSink(accepted: boolean) {
  const sink = new Writable();
  const lines: string[] = [];
  let complete!: (error?: Error | null) => void;
  Object.defineProperty(sink, "write", {
    value: (line: string, callback: typeof complete) => {
      lines.push(line);
      complete = callback;
      return accepted;
    },
  });
  return { complete: (error?: Error) => complete(error), lines, sink };
}

test("JSONL rejects when an accepted write later fails its callback", async () => {
  const fake = heldSink(true);
  const error = new Error("fixture write failed");
  const pending = assert.rejects(emitToStdout({ type: "fixture" }, fake.sink), (actual) => actual === error);
  fake.complete(error);
  // Writable may emit the same error after reporting it to the write callback.
  fake.sink.emit("error", error);
  await pending;
  assert.equal(fake.sink.listenerCount("error"), 0);
  assert.equal(fake.sink.listenerCount("close"), 0);
});

test("JSONL rejects on close before completion without waiting for drain", async () => {
  const fake = heldSink(false);
  const pending = assert.rejects(emitToStdout({ type: "fixture" }, fake.sink), /closed before JSONL write completed/u);
  fake.sink.emit("close");
  await pending;
  assert.equal(fake.sink.listenerCount("error"), 0);
  assert.equal(fake.sink.listenerCount("close"), 0);
});

for (const accepted of [true, false]) {
  test(`JSONL succeeds only after the complete line's callback (write returned ${accepted})`, async () => {
    const fake = heldSink(accepted);
    let resolved = false;
    const pending = emitToStdout({ type: "fixture" }, fake.sink).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    assert.equal(resolved, false);
    assert.deepEqual(fake.lines, ['{"type":"fixture"}\n']);
    fake.complete();
    await pending;
    assert.equal(fake.sink.listenerCount("error"), 0);
    assert.equal(fake.sink.listenerCount("close"), 0);
  });
}

test("stringifyForJsonl leaves no raw U+2028 or U+2029 and round-trips", () => {
  const msg = { text: "a\u2028b\u2029c" };
  const line = stringifyForJsonl(msg);
  assert.equal(/[\u2028\u2029]/u.test(line), false);
  assert.deepEqual(JSON.parse(line), msg);
});

async function collectLines(feed: (input: PassThrough) => void): Promise<string[]> {
  const input = new PassThrough();
  const reader = new JsonlLineReader(input);
  const lines: string[] = [];
  const done = (async () => {
    for await (const line of reader) {
      lines.push(line);
    }
  })();
  feed(input);
  await done;
  return lines;
}

test("JsonlLineReader splits on LF only: U+2028, U+2029 and a lone CR stay inside the line", async () => {
  const lines = await collectLines((input) => {
    input.write('{"t":"a\u2028b\u2029c\rd"}\n{"t":"2"}\r\n');
    input.end();
  });
  assert.deepEqual(lines, ['{"t":"a\u2028b\u2029c\rd"}', '{"t":"2"}']);
});

test("JsonlLineReader joins chunk boundaries, including inside a multi-byte character", async () => {
  const bytes = Buffer.from('{"t":"é€"}\n{"t":"2"}', "utf8");
  const lines = await collectLines((input) => {
    for (const byte of bytes) {
      input.write(Buffer.from([byte]));
    }
    input.end();
  });
  assert.deepEqual(lines, ['{"t":"é€"}', '{"t":"2"}']);
});

test("JsonlLineReader delivers a final unterminated line, then closes once", async () => {
  const input = new PassThrough();
  const reader = new JsonlLineReader(input);
  const events: string[] = [];
  reader.on("line", (line) => events.push(`line:${line}`));
  reader.on("close", () => events.push("close"));
  input.write("one\npartial");
  input.end();
  await new Promise((resolve) => reader.once("close", resolve));
  assert.deepEqual(events, ["line:one", "line:partial", "close"]);
});

test("JsonlLineReader forwards an input error", async () => {
  const input = new PassThrough();
  const reader = new JsonlLineReader(input);
  const failure = new Error("pipe broke");
  const seen = new Promise<Error>((resolve) => reader.once("error", resolve));
  input.destroy(failure);
  assert.equal(await seen, failure);
});
