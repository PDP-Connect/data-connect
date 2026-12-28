// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { CdpCompanion } from "./cdp-adapter.ts";

type Viewport = Parameters<CdpCompanion["start"]>[0];
type Frame = Parameters<Parameters<CdpCompanion["onFrame"]>[0]>[0];
type OutputEvent = Parameters<Parameters<CdpCompanion["onEvent"]>[0]>[0];

/** A window that the shown page opened. */
export interface SecondWindow {
  /** Asks the browser to close it. */
  readonly close: () => Promise<unknown>;
  readonly companion: CdpCompanion;
}

interface ShownWindow {
  /** The address that belongs beside its picture. */
  address: OutputEvent | null;
  readonly close: (() => Promise<unknown>) | null;
  readonly companion: CdpCompanion;
  readonly targetId: string | null;
}

/**
 * Shows and controls the window that the person has to use now.
 *
 * A sign-in can go on in a second window ("Continue with Google"). The DevTools protocol streams one window at a time, so
 * without this the person sees only the first one and cannot go on. A window that the shown page opened comes to the
 * front. When it closes, or the person goes back (`close_window`), the one behind it is shown again.
 *
 * The person decides from the address whether to type a password, so the viewer always hears the address of the window
 * whose picture it gets: `popup_opened` and `popup_closed` come after the change and are followed by that address.
 */
export function createWindowFollowingCompanion({
  log,
  openWindow,
  page,
}: {
  log: (level: "info" | "warn", message: string, details?: Record<string, unknown>) => void;
  openWindow: (targetId: string) => SecondWindow;
  /** The page that the sign-in started in. */
  page: CdpCompanion;
}): CdpCompanion {
  const frameHandlers = new Set<(frame: Frame) => void>();
  const eventHandlers = new Set<(event: OutputEvent) => void>();
  /** The first one is the page. The last one is in front. */
  const windows: ShownWindow[] = [{ address: null, close: null, companion: page, targetId: null }];
  let opening: CdpCompanion | null = null;
  let lastFrame: Frame | null = null;
  let viewport: Viewport;
  let stopped = false;
  /** Windows open and close one after the other, or a quick close could overtake its open. */
  let changes: Promise<void> = Promise.resolve();

  const front = () => windows.at(-1)?.companion ?? page;

  function send(event: OutputEvent): void {
    for (const handler of eventHandlers) {
      handler(event);
    }
  }

  function sendAddress(): void {
    const address = windows.at(-1)?.address;
    if (address) {
      send(address);
    }
  }

  function listenTo(shown: ShownWindow): void {
    const { companion } = shown;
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
        const { targetId, url } = event;
        changeWindows(() => show(targetId, typeof url === "string" ? url : ""));
        return;
      }
      if (event.kind === "popup_closed" && typeof event.targetId === "string") {
        const { targetId } = event;
        changeWindows(() => leave(targetId));
        return;
      }
      if (event.kind === "url_changed") {
        shown.address = event;
      }
      // The address and the keyboard belong to the window that is shown.
      if (companion === front()) {
        send(event);
      }
    });
  }

  function changeWindows(change: () => Promise<void>): Promise<void> {
    changes = changes
      .then(() => (stopped ? undefined : change()))
      .catch((err: unknown) => {
        if (!stopped) {
          log("warn", "cdp_window_change_failed", { error: err instanceof Error ? err.message : String(err) });
        }
      });
    return changes;
  }

  async function show(targetId: string, url: string): Promise<void> {
    const { close, companion } = openWindow(targetId);
    const shown: ShownWindow = { address: { kind: "url_changed", url }, close, companion, targetId };
    listenTo(shown);
    opening = companion;
    try {
      await companion.start(viewport);
    } catch (err) {
      await companion.stop();
      throw err;
    } finally {
      opening = null;
    }
    if (stopped) {
      await companion.stop();
      return;
    }
    windows.push(shown);
    send({ kind: "popup_opened", targetId, url });
    sendAddress();
  }

  async function leave(targetId: string): Promise<void> {
    const index = windows.findIndex((window) => window.targetId === targetId);
    if (index < 0) {
      return;
    }
    const closed = windows.splice(index);
    for (const { targetId: closedId } of closed) {
      send({ kind: "popup_closed", targetId: closedId });
    }
    sendAddress();
    await Promise.all(closed.map(({ companion }) => companion.stop()));
    if (viewport) {
      // The window behind may have an older size, and it sends a picture only after a change.
      await front().dispatch({ ...viewport, type: "viewport" });
    }
  }

  /** Goes back one window. It leaves the window even if the browser does not close it, or the person could be stuck. */
  async function goBack(): Promise<void> {
    const shown = windows.at(-1);
    if (!(shown?.close && shown.targetId)) {
      return;
    }
    await shown.close().catch(() => undefined);
    await leave(shown.targetId);
  }

  for (const shown of windows) {
    listenTo(shown);
  }

  return {
    ackFrame: (sessionId) => front().ackFrame(sessionId),
    browser_session_id: page.browser_session_id,
    async dispatch(event) {
      if (isObject(event) && event.type === "close_window") {
        await changeWindows(goBack);
        return;
      }
      if (isViewport(event)) {
        viewport = event;
      }
      await front().dispatch(event);
    },
    onEvent(handler) {
      eventHandlers.add(handler);
      // A viewer that joins later needs the way back and the address, as it needs the last picture.
      for (const { address, targetId } of windows) {
        if (targetId) {
          handler({ kind: "popup_opened", targetId, url: address?.url ?? "" });
        }
      }
      const address = windows.at(-1)?.address;
      if (address) {
        handler(address);
      }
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
      // Starting a window can take long, and nobody will see it.
      await opening?.stop();
      await changes;
      await Promise.all(windows.map(({ companion }) => companion.stop()));
      frameHandlers.clear();
      eventHandlers.clear();
    },
  };
}

function isViewport(event: unknown): event is NonNullable<Viewport> & { type: "viewport" } {
  return isObject(event) && event.type === "viewport";
}

function isObject(value: unknown): value is { readonly type?: unknown } {
  return typeof value === "object" && value !== null;
}
