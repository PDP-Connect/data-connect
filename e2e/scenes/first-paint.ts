// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Runs in the page before any of its scripts (`page.addInitScript`). It remembers every phrase of `forbidden`
 * that was visible at any moment from the first parsed byte, so a page that paints the wrong thing and then
 * settles on the right one still fails its `absent` check. The settled text alone cannot tell the two apart.
 * The seen phrases are read from `window.__sceneForbiddenSeen`.
 */
export function watchForbiddenText(forbidden: readonly string[]): void {
  const seen: string[] = []
  ;(window as unknown as { __sceneForbiddenSeen: string[] }).__sceneForbiddenSeen = seen
  const look = () => {
    // innerText is what a person can see: it leaves out scripts and hidden streamed content. jsdom has no innerText.
    const text = document.body?.innerText ?? document.body?.textContent ?? ""
    for (const phrase of forbidden) if (text.includes(phrase) && !seen.includes(phrase)) seen.push(phrase)
  }
  new MutationObserver(look).observe(document, { characterData: true, childList: true, subtree: true })
  document.addEventListener("DOMContentLoaded", look)
}

/** The phrases `watchForbiddenText` saw, read after the page settled. */
export function forbiddenSeenScript(): string[] {
  return (window as unknown as { __sceneForbiddenSeen?: string[] }).__sceneForbiddenSeen ?? []
}
