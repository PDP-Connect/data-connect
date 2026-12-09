// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { ACCOUNTING_REPORTER_FD } from "../child-process-output.ts";
import accountingReporter from "./node-reporter.ts";

/** Only this canonical reporter uses the parent's extra pipe; Node's stdout/stderr remain diagnostic. */
export default async function reporterOnPipe(source: Parameters<typeof accountingReporter>[0]): Promise<void> {
  await pipeline(accountingReporter(source), createWriteStream("", { fd: ACCOUNTING_REPORTER_FD }));
}
