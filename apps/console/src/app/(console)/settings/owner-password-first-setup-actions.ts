"use server";
import {
  ownerPasswordOwnerSet,
  requestOwnerPasswordWindow,
} from "pdpp-reference-implementation/owner-password-owner-set";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { requireDashboardAccess } from "../lib/dashboard-access.ts";
import { hasValidDesktopWindowProofCookie } from "../lib/owner-credential-client.ts";
import { loadOtherSignIns } from "./other-sign-ins-data.ts";
import { PASSWORD_WINDOW_FAILED } from "./password-window-words.ts";

export async function canOpenOwnerPasswordWindowAction(): Promise<boolean> {
  await requireDashboardAccess("/settings");
  return process.env.PDPP_MANAGED_DESKTOP_HOST === "1" && (await hasValidDesktopWindowProofCookie());
}

export async function requestOwnerPasswordWindowAction(): Promise<{ ok: true } | { ok: false; message: string }> {
  await requireDashboardAccess("/settings");
  if (process.env.PDPP_MANAGED_DESKTOP_HOST !== "1") {
    return {
      ok: false,
      message: "Open the DataConnect desktop app to set the owner password.",
    };
  }
  // The window opens on the owner's desktop; only the desktop's own webview
  // may ask for it, not a browser reaching the console over remote access.
  if (!(await hasValidDesktopWindowProofCookie())) {
    return {
      ok: false,
      message: "Open Settings from the local desktop app to set the owner password.",
    };
  }
  try {
    if (await ownerPasswordOwnerSet(process.env.PDPP_DATA_DIR || "data")) {
      return {
        ok: false,
        message: "Use Settings to change the existing owner password.",
      };
    }
    await requestOwnerPasswordWindow(process.env.PDPP_DATA_DIR || "data", {
      purpose: "initial_setup",
      // Said to the window, which leaves out the sentence about signing others out when nothing else is signed in.
      otherSignIns: await loadOtherSignIns(),
    });
    return { ok: true };
  } catch (err) {
    // The error can carry a file path or an operating-system code, so the page gets words and the server log gets the error.
    console.error("[owner-password] Could not open the password window", err);
    return { ok: false, message: PASSWORD_WINDOW_FAILED };
  }
}
