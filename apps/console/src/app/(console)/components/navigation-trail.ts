// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { NAV_DESTINATIONS } from "@pdpp/brand-react/navigation";

type Crumb = { href?: string; label: string };

/** A page below a menu destination keeps that destination's current label. */
export function navTrail(menuHref: string): { href: string; label: string }[];
export function navTrail(menuHref: string, ...pages: { href: string; label: string }[]): { href: string; label: string }[];
export function navTrail(menuHref: string, ...pages: Crumb[]): Crumb[];
export function navTrail(menuHref: string, ...pages: Crumb[]): Crumb[] {
  const destination = NAV_DESTINATIONS.find((item) => item.href === menuHref);
  if (!destination) throw new Error(`No menu destination for ${menuHref}`);
  return [{ href: destination.href, label: destination.label }, ...pages];
}
