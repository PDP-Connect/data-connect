// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// What DataConnect told its operator about one request or one stored value, read from the server's own log (adapter
// contract sections 4.12 and 6.4, fault `operator-receipt`). It only reads.
//
//   node operator-receipt.mjs LOG '{"requestId","kind","from","to"}'
//
// internal-fault: the log line that carries the failed request's id, and whether it names a storage error.
// invalid-stored-time: DataConnect reports a stored value that is no date when it saves the record, once, so the whole
// log of this server is read and not only the lines of the request.

import { readFileSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";

const [logFile, text] = process.argv.slice(2);
const { requestId, kind, from, to } = JSON.parse(text);
const INVALID_TIME = "[records] a stored value is not a date, so reads limited by time leave the record out: ";
const STORAGE_CODES = new Set(["SQLITE_ERROR", "ERR_SQLITE_ERROR"]);

const lines = () => stripVTControlCharacters(readFileSync(logFile, "utf8")).split("\n");

/** The fields of the error line that carries this request's id. A line of the log is a header and its indented fields. */
function failureOf(id) {
  let block = {};
  const blocks = [];
  for (const line of lines()) {
    const field = /^ {4}(\w+): (.*)$/u.exec(line);
    if (field) block[field[1]] = field[2].replace(/^"|"$/gu, "");
    else if (/^\[[\d:.]+\] /u.test(line)) blocks.push((block = { header: line }));
  }
  return blocks.find((entry) => entry.request_id === id && / ERROR /u.test(entry.header));
}

function reportedTimes() {
  return lines()
    .filter((line) => line.startsWith(INVALID_TIME))
    .map((line) => JSON.parse(line.slice(INVALID_TIME.length)))
    .map(({ stream, record, field }) => ({ stream, id: record, field }));
}

const receipt = { requestId, kind, interval: { from, to } };
if (kind === "invalid-stored-time") {
  process.stdout.write(JSON.stringify({ ...receipt, captured: true, reports: reportedTimes() }));
} else {
  // The log is written by a thread of its own, so the line can come a moment after the answer.
  let failure = failureOf(requestId);
  for (let tries = 0; !failure && tries < 20; tries += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    failure = failureOf(requestId);
  }
  process.stdout.write(JSON.stringify({ ...receipt, captured: true, storageFault: STORAGE_CODES.has(failure?.errorCode) }));
}
