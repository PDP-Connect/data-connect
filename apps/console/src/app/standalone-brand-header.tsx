// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { BrandMark } from "@pdpp/brand-react";
import styles from "./invite/invite.module.css";

/**
 * The product's mark and name above a page that stands alone (an invitation, a sign-in help link). It is the
 * monochrome mark the console and the hosted sign-in page draw; the blue app icon is for the installed app only.
 */
export function StandaloneBrandHeader() {
  return (
    <header className={styles.brand}>
      <BrandMark />
      DataConnect
    </header>
  );
}
