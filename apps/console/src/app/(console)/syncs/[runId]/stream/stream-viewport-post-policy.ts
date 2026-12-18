// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Post on real stage width or orientation changes. A phone address-bar collapse that only changes its height
 * in the same orientation must not move the remote screen. The size sent when the session opened
 * is only an estimate (the whole window, before the viewer lays out its bar).
 * The first picture measurement may correct this estimate.
 * Keyboard suppression remains separate.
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
  if (!force && mobile && previous && !previousIsEstimate && previous.width === next.width && isLandscape(previous) === isLandscape(next)) {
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
