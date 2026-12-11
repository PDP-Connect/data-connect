// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** What the desktop host says about restarting itself. Read on the server, passed to client pages. */
export type DesktopRestartOffer = { launchId: string; viaNavigation: boolean };

/** The desktop host's restart offer, or null where DataConnect is not run by the desktop app. */
export function desktopRestartOffer(): DesktopRestartOffer {
  return {
    launchId: process.env.PDPP_DESKTOP_LAUNCH_ID ?? "",
    viaNavigation: process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION === "1",
  };
}

export function isDesktopWebview(): boolean {
  return typeof window !== "undefined" && (window as Window & { __PDPP_DESKTOP_WEBVIEW__?: boolean }).__PDPP_DESKTOP_WEBVIEW__ === true;
}

/** True only inside the desktop window whose host handles the restart path. */
export function canRestartDesktop(offer: DesktopRestartOffer | null | undefined): boolean {
  return Boolean(offer?.viaNavigation) && isDesktopWebview();
}
