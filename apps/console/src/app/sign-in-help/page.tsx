// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import styles from "../invite/invite.module.css";
import { StandaloneBrandHeader } from "../standalone-brand-header.tsx";
import { SignInHelpFlow } from "./sign-in-help-flow.tsx";

export const metadata: Metadata = {
  title: "Choose a new password · DataConnect",
  robots: { index: false, follow: false },
};

/** Where an admin's one-use help link lands (people-sign-in-help.ts on the server). Used signed out. */
export default function SignInHelpPage() {
  return (
    <main className={styles.page}>
      <StandaloneBrandHeader />
      <SignInHelpFlow />
    </main>
  );
}
