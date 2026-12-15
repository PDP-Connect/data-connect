// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The computer the download button names, decided from what the browser says about itself. The installers are for a Mac, a Windows PC
// or a Linux PC, so a phone or a tablet is never offered one by an operating system's name: it gets null, and the button stays plain.

/** Agents of a phone, a tablet, or a computer no installer runs on (ChromeOS). Tested before any desktop name. */
const NOT_A_DESKTOP = /iPhone|iPad|iPod|CriOS|FxiOS|Android|Mobile|Windows Phone|CrOS|Tizen|KaiOS|webOS|Silk|Kindle/i;

/**
 * "Mac", "Windows" or "Linux", or null when the visitor is on a phone, a tablet, ChromeOS or something unknown.
 * iPadOS Safari sends the agent of a Mac by default, but a Mac has no touch screen: a device that says Mac with more than one touch point is an iPad.
 */
export function computerName(userAgent: string, touchPoints: number): "Mac" | "Windows" | "Linux" | null {
  if (NOT_A_DESKTOP.test(userAgent)) return null;
  if (/Mac/i.test(userAgent)) return touchPoints > 1 ? null : "Mac";
  if (/Windows/i.test(userAgent)) return "Windows";
  if (/Linux|X11/i.test(userAgent)) return "Linux";
  return null;
}
