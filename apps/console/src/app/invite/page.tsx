// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import styles from "./invite.module.css";
import { InviteFlow } from "./invite-flow.tsx";
import { StandaloneBrandHeader } from "../standalone-brand-header.tsx";

export const metadata: Metadata = {
  title: "Accept an invitation · DataConnect",
  robots: { index: false, follow: false },
};

export default function InvitePage() {
  return (
    <main className={styles.page}>
      <StandaloneBrandHeader />
      <InviteFlow />
    </main>
  );
}
