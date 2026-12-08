// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// One app start, for `reachability-socket-home.test.ts`: settle the home for a scratch data folder
// as if the old folder were on another disk, pause after the copy so two starts overlap, and print
// where it ended up. Arguments: data folder, account folder. It writes `copying` to stderr once it
// holds the lock and has copied, so a test can stop it at that moment.
import { rename } from "node:fs/promises";
import { join } from "node:path";
import { copyTreeSynced, settleDesktopGozarHome, type MoveFiles } from "../../server/reachability/socket-home.ts";

const [dataDir, userHome] = process.argv.slice(2) as [string, string];
const legacy = join(dataDir, "reachability");
const files = {
  rename: (async (from: string, to: string) => {
    if ((from === legacy || from.startsWith(`${legacy}.moving-`)) && !to.startsWith(`${legacy}.moving-`)) throw Object.assign(new Error("cross-device link"), { code: "EXDEV" });
    return rename(from, to);
  }) as typeof rename,
  cp: (async (from: string, to: string, options: Parameters<MoveFiles["cp"]>[2]) => {
    await copyTreeSynced(from, to, options);
    console.error("copying");
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.COPY_PAUSE_MS ?? 0)));
  }) as MoveFiles["cp"],
};
const settled = await settleDesktopGozarHome(dataDir, { env: {}, files, platform: "linux", userHome, lockWaitMs: Number(process.env.LOCK_WAIT_MS ?? 30_000) });
console.log(JSON.stringify(typeof settled === "string" ? { home: settled } : settled));
