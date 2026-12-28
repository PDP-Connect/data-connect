// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { CdpCompanion } from "./cdp-adapter.ts";

type Viewport = Parameters<CdpCompanion["start"]>[0];
type Frame = Parameters<Parameters<CdpCompanion["onFrame"]>[0]>[0];
type OutputEvent = Parameters<Parameters<CdpCompanion["onEvent"]>[0]>[0];

interface OpenWindow {
  readonly companion: CdpCompanion;
  readonly targetId: string | null;
}

/**
 * Shows and controls the window that the person has to use now.
 *
 * A sign-in can go on in a second window ("Continue with Google"). The DevTools protocol streams one window at a time, so
 * without this the person sees only the first one and cannot go on. A window that the shown page opened comes to the
 * front. When it closes, the one behind it is shown again.
 */
export function createWindowFollowingCompanion({
  log,
  openWindow,
  page,
}: {
  log: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void;
  openWindow: (targetId: string) => CdpCompanion;
  /** The page that the sign-in started in. */
  page: CdpCompanion;
}): CdpCompanion {
  const frameHandlers = new Set<(frame: Frame) => void>();
  const eventHandlers = new Set<(event: OutputEvent) => void>();
  /** The first one is the page. The last one is in front. */
  const windows: OpenWindow[] = [];
  let lastFrame: Frame | null = null;
  let viewport: Viewport;
  let stopped = false;
  /** Windows open and close one after the other, or a quick close could overtake its open. */
  let changes: Promise<void> = Promise.resolve();

  const front = () => windows.at(-1)?.companion ?? page;

  function listenTo(companion: CdpCompanion): void {
    companion.onFrame((frame) => {
      if (companion !== front()) {
        return;
      }
      lastFrame = frame;
      for (const handler of frameHandlers) {
        handler(frame);
      }
    });
    companion.onEvent((event) => {
      if (event.kind === "popup_opened" && typeof event.targetId === "string") {
        changeWindows(show, event.targetId);
      } else if (event.kind === "popup_closed" && typeof event.targetId === "string") {
        changeWindows(leave, event.targetId);
      } else if (companion !== front()) {
        // The address and the keyboard belong to the window that is shown.
        return;
      }
      for (const handler of eventHandlers) {
        handler(event);
      }
    });
  }

  function changeWindows(change: (targetId: string) => Promise<void>, targetId: string): void {
    changes = changes
      .then(() => (stopped ? undefined : change(targetId)))
      .catch((err: unknown) => {
        log("warn", "cdp_window_change_failed", { error: err instanceof Error ? err.message : String(err) });
      });
  }

  async function show(targetId: string): Promise<void> {
    const companion = openWindow(targetId);
    listenTo(companion);
    try {
      await companion.start(viewport);
    } catch (err) {
      await companion.stop();
      throw err;
    }
    if (stopped) {
      await companion.stop();
      return;
    }
    windows.push({ companion, targetId });
  }

  async function leave(targetId: string): Promise<void> {
    const index = windows.findIndex((window) => window.targetId === targetId);
    if (index < 0) {
      return;
    }
    const closed = windows.splice(index);
    await Promise.all(closed.map(({ companion }) => companion.stop()));
    if (viewport) {
      // The window behind may have an older size, and it sends a picture only after a change.
      await front().dispatch({ ...viewport, type: "viewport" });
    }
  }

  windows.push({ companion: page, targetId: null });
  listenTo(page);

  return {
    ackFrame: (sessionId) => front().ackFrame(sessionId),
    browser_session_id: page.browser_session_id,
    async dispatch(event) {
      if (isViewport(event)) {
        viewport = event;
      }
      await front().dispatch(event);
    },
    onEvent(handler) {
      eventHandlers.add(handler);
      return () => eventHandlers.delete(handler);
    },
    onFrame(handler) {
      frameHandlers.add(handler);
      if (lastFrame) {
        handler(lastFrame);
      }
      return () => frameHandlers.delete(handler);
    },
    readRemoteSelection: () => front().readRemoteSelection(),
    async start(startViewport) {
      viewport = startViewport;
      await page.start(startViewport);
    },
    async stop() {
      stopped = true;
      await changes;
      await Promise.all(windows.map(({ companion }) => companion.stop()));
      frameHandlers.clear();
      eventHandlers.clear();
    },
  };
}

function isViewport(event: unknown): event is NonNullable<Viewport> & { type: "viewport" } {
  return typeof event === "object" && event !== null && (event as { type?: unknown }).type === "viewport";
}
