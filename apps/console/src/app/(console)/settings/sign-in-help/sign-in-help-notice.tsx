"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "../../components/button.tsx";
import type { SignInHelpActionResult } from "./sign-in-help-actions.ts";
import { SIGN_IN_HELP_PATH } from "./sign-in-help-words.ts";

/** The notice at the top of Home after an admin's link was used. It stays until the person dismisses it. */
export function SignInHelpNotice({
  sentence,
  dismiss,
}: {
  sentence: string;
  dismiss: () => Promise<SignInHelpActionResult>;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function onDismiss() {
    setBusy(true);
    setProblem("");
    try {
      const result = await dismiss();
      if (result.ok) { router.refresh(); }
      else { setProblem(result.message); }
    } catch {
      setProblem("That change couldn’t be saved. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label="Your sign-in was reset" className="rr-g-stack" role="status">
      <p>{sentence}</p>
      <div className="rr-g-buttons">
        <Link href={SIGN_IN_HELP_PATH} prefetch={false}>
          Password and sign-in
        </Link>
        <Button disabled={busy} onClick={() => void onDismiss()} tone="outlined" type="button">
          Dismiss
        </Button>
      </div>
      {problem ? <p role="alert">{problem}</p> : null}
    </section>
  );
}
