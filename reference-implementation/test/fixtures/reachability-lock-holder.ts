// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Holds the move lock beside a remote access home, as a start does while it moves the files, for
// `reachability-fresh-start.test.ts`. Prints `held` once it has the lock, releases it when a line
// arrives on stdin, and then exits. Argument: the home folder.
import { withMoveLock } from "../../server/reachability/socket-home.ts";

const [home] = process.argv.slice(2) as [string];
await withMoveLock(home, async () => {
  console.log("held");
  await new Promise<void>((resolve) => process.stdin.once("data", () => resolve()));
});
