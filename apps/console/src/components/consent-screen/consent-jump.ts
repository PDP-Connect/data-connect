// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * With nothing ticked, the hint beside Allow is a link to the source list, which can sit below the
 * fold. Following it scrolls to the list and puts the keyboard on the first choice the person can
 * tick, or on the list itself when there is none (every choice disabled, or filtered out).
 *
 * The click is cancelled only once there is a list to go to. Without one, the link keeps its
 * ordinary jump to `#<listId>`, so the hint never does nothing.
 */
export function jumpToSourceList(event: { preventDefault(): void }, listId: string, doc: Document = document): void {
  const list = doc.getElementById(listId);
  if (!list) {
    return;
  }
  event.preventDefault();
  list.scrollIntoView({ block: "start" });
  // `:not(:disabled)` also skips a choice inside a disabled fieldset; `checkVisibility` skips one that is
  // hidden or collapsed (jsdom has none, so it falls back to the `hidden` attribute).
  const choice = Array.from(list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:not(:disabled)')).find(
    (box) => (typeof box.checkVisibility === "function" ? box.checkVisibility() : !box.closest("[hidden]")),
  );
  (choice ?? list).focus({ preventScroll: true });
}
