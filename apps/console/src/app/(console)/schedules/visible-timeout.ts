// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Consume a notification's remaining time only while its document is visible. */
export function visibleTimeout(page: EventTarget & { readonly hidden: boolean }, expire: () => void, duration: number) {
  let remaining = duration;
  let started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const visibility = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(0, remaining - (Date.now() - started));
    }
    if (!page.hidden) {
      started = Date.now();
      timer = setTimeout(() => {
        timer = undefined;
        page.removeEventListener("visibilitychange", visibility);
        expire();
      }, remaining);
    }
  };
  visibility();
  page.addEventListener("visibilitychange", visibility);
  return () => {
    clearTimeout(timer);
    page.removeEventListener("visibilitychange", visibility);
  };
}
