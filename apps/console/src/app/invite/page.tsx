// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import Image from "next/image";
import styles from "./invite.module.css";
import { InviteFlow } from "./invite-flow.tsx";

export const metadata: Metadata = {
  title: "Accept an invitation · DataConnect",
  robots: { index: false, follow: false },
};

export default function InvitePage() {
  return (
    <main className={styles.page}>
      <header className={styles.brand}>
        <Image alt="" height={20} src="/brand/dataconnect-mark.svg" width={20} />
        DataConnect
      </header>
      <InviteFlow />
    </main>
  );
}
