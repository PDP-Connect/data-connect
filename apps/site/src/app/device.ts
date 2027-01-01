// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// What the visitor is on, decided from what the browser says about itself. The installers are for a Mac, a Windows PC or a Linux PC, so a phone or a
// tablet is never taken for one of them, whatever its agent borrows from a computer's.

export type Device = "Mac" | "Windows" | "Linux" | "phone";

/** Agents of a phone or a tablet. Tested before any desktop name: Android's says Linux, and an iPhone's says Mac OS X. */
const PHONE = /iPhone|iPad|iPod|CriOS|FxiOS|Android|Mobile|Windows Phone|Tizen|KaiOS|webOS|Silk|Kindle/i;

/** The one Linux the installers run on. Other processors (aarch64, armv7l, i686) and ChromeOS, whose agent says X11 too, are left out by not being named. */
const LINUX = /Linux (?:x86_64|amd64)/i;

/**
 * The visitor's device ("phone" is any phone or tablet), or null for a computer no installer runs on and for anything unknown.
 * iPadOS Safari sends the agent of a Mac by default, but a Mac has no touch screen: a device that says Mac with more than one touch point is an iPad.
 * An Android tablet asking for desktop sites sends the agent of a Linux PC, and so does a Linux laptop with a touch screen. Nothing tells the two apart, so both are unknown.
 */
export function deviceOf(userAgent: string, touchPoints: number): Device | null {
  if (PHONE.test(userAgent)) return "phone";
  if (/Mac/i.test(userAgent)) return touchPoints > 1 ? "phone" : "Mac";
  if (/Windows/i.test(userAgent)) return "Windows";
  if (LINUX.test(userAgent) && touchPoints <= 1) return "Linux";
  return null;
}

/** The part of the browser's own report (User-Agent Client Hints) that tells an Intel Mac from one with an Apple chip. Chrome and Edge have it; Safari and Firefox do not. */
export interface ChipReport {
  getHighEntropyValues(hints: string[]): Promise<{ architecture?: string }>;
}

/**
 * Whether the browser says outright that this Mac has an Intel chip. Every Mac browser's agent says "Intel", Apple chip or not, so only the
 * report counts. Undefined when the browser does not tell: the page then offers the Apple chip's file, and says where a person sees which chip they have.
 */
export async function saysIntel(report: ChipReport | undefined): Promise<boolean | undefined> {
  try {
    const architecture = (await report?.getHighEntropyValues(["architecture"]))?.architecture;
    return architecture ? architecture === "x86" : undefined;
  } catch {
    return undefined;
  }
}
