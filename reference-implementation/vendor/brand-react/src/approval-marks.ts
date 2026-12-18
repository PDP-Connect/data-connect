// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The shell navigation drawing, reused by server HTML without a second icon or palette. */
export const NAV_BRAND_MARK = {
  viewBox: "120 190 606 452",
  width: 22,
  height: 16,
  paths: [
    "M188.955 197.596C309.404 197.596 407.047 295.552 407.047 416C407.047 536.449 309.404 634.405 188.955 634.405C187.051 634.405 185.153 634.38 183.262 634.332C161.511 633.772 150.635 633.492 140.716 623.315C130.797 613.137 130.797 599.88 130.797 573.367V258.633C130.797 232.12 130.797 218.864 140.716 208.686C150.636 198.508 161.511 198.229 183.262 197.669C185.154 197.621 187.051 197.596 188.955 197.596Z",
    "M657.638 634.404C537.19 634.404 439.547 536.449 439.547 416.001C439.547 295.552 537.19 197.596 657.638 197.596C659.542 197.596 661.44 197.621 663.332 197.669C685.082 198.229 695.958 198.509 705.877 208.686C715.797 218.864 715.797 232.121 715.797 258.634L715.797 573.368C715.797 599.88 715.797 613.136 705.877 623.314C695.957 633.492 685.082 633.772 663.331 634.331C661.44 634.379 659.542 634.404 657.638 634.404Z",
  ],
} as const;

/**
 * The letter tile for a source with no accepted logo, identical in both
 * approval renderers. The console draws it through ConnectorMark; the
 * server's approval pages are server-rendered HTML and cannot reuse that
 * React component, so they draw this same letter in the same tile instead.
 * No stand-in glyph: a connector with no mark gets its letter, everywhere.
 */
export function approvalSourceMarkLetter(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toLocaleUpperCase();
}
