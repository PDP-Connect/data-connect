// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * When the viewer tells the server its size. The remote browser is resized by every post, so a phone must post
 * once at start and again only on a real orientation change: the address bar sliding away or the keyboard opening
 * changes the height, not the shape of the phone, and must not move the remote screen. The size sent when the
 * session was opened is only an estimate (the whole window, before the page's own bar takes its share), so the
 * first measured size of the picture may correct it.
 */
import type { StreamViewerCommand } from "@opendatalabs/remote-surface/client";

export interface ViewportPostDecision {
  action: "post" | "suppress";
  reason: string;
}

interface ViewportSize {
  height: number;
  width: number;
}

function isLandscape(size: ViewportSize): boolean {
  return size.width > size.height;
}

export function decideViewportPost({
  controlCommand,
  force,
  keyboardResizeSuppress,
  mobile,
  next,
  previous,
  previousIsEstimate,
}: {
  controlCommand: StreamViewerCommand | null;
  force: boolean;
  keyboardResizeSuppress: boolean;
  mobile: boolean;
  next: ViewportSize;
  previous: ViewportSize | null;
  /** `previous` is the size the session was opened with, not one the viewer measured. */
  previousIsEstimate: boolean;
}): ViewportPostDecision {
  if (!force && keyboardResizeSuppress) {
    return { action: "suppress", reason: "keyboard-resize" };
  }
  if (!force && mobile && previous && !previousIsEstimate && isLandscape(previous) === isLandscape(next)) {
    return { action: "suppress", reason: "same-orientation" };
  }
  if (!force && controlCommand?.type === "viewport.hold") {
    return { action: "suppress", reason: controlCommand.reason };
  }
  return {
    action: "post",
    reason: controlCommand?.type === "viewport.post" ? controlCommand.reason : "post",
  };
}
