// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Installed by `page.addInitScript`, this samples the main document's rendered text on animation frames.
 * Frame sampling catches text shown by a style or attribute change, including prompts gone by the settled check.
 */
export function watchForbiddenText(forbidden: readonly string[]): void {
  if (window !== window.top) return

  const witness = window as unknown as { __sceneForbiddenSeen?: string[] }
  const seen: string[] = []
  const sample = () => {
    if (document.body) {
      const text = document.body.innerText
      for (const phrase of forbidden) if (text.includes(phrase) && !seen.includes(phrase)) seen.push(phrase)
      witness.__sceneForbiddenSeen = seen
    }
    if (seen.length < forbidden.length) requestAnimationFrame(sample)
  }
  requestAnimationFrame(sample)
}

/** The phrases seen so far, or null if the watcher never sampled the document. */
export function forbiddenSeenScript(): string[] | null {
  return (window as unknown as { __sceneForbiddenSeen?: string[] }).__sceneForbiddenSeen ?? null
}
