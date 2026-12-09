// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { IcInput } from "@pdpp/brand-react";
import Link from "next/link";
import type { FormEvent, } from "react";
import { useEffect, useRef, useState } from "react";
import { Button, buttonClass } from "../(console)/components/button.tsx";
import { Field } from "../(console)/components/field.tsx";
import { BoundedLoading, STILL_LOADING_DELAY_MS } from "../(console)/components/bounded-loading.tsx";
import { TaskPage } from "../(console)/components/page-kinds.tsx";
import {
  LINK_ENDS_SESSIONS,
  LINK_ADDRESS_CHANGED,
  LINK_ADDRESS_CHANGED_NO_CODE,
  LINK_OTHER_BROWSER,
  LINK_OTHER_BROWSER_NO_CODE,
  LINK_OTHER_WAYS,
  LINK_USE_RECOVERY_CODE,
  LINK_SIGNED_IN,
  LINK_UNAVAILABLE,
} from "../(console)/settings/sign-in-help/sign-in-help-words.ts";

type Screen =
  | { kind: "loading" | "unavailable" | "signed-in" | "failed" }
  | { kind: "other-browser" | "address-changed"; hasRecoveryCode: boolean }
  | { kind: "form"; signInName: string | null }
  | { kind: "done"; signInName: string | null };

function postOwner(path: "/owner/sign-in-help/preview" | "/owner/sign-in-help/use", body: object, signal?: AbortSignal) {
  return fetch(path, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
    body: JSON.stringify(body),
    signal,
  });
}

async function refusal(response: Response): Promise<Screen | null> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown }; hasRecoveryCode?: unknown } | null;
  const hasRecoveryCode = body?.hasRecoveryCode === true;
  switch (body?.error?.code) {
    case "already_signed_in":
      return { kind: "signed-in" };
    case "sign_in_help_other_browser":
      return { kind: "other-browser", hasRecoveryCode };
    case "sign_in_help_address_changed":
      return { kind: "address-changed", hasRecoveryCode };
    case "sign_in_help_link_unavailable":
    case "owner_auth_disabled":
      return { kind: "unavailable" };
    default:
      return null;
  }
}

async function preview(token: string, signal?: AbortSignal): Promise<Screen> {
  if (!token) {
    return { kind: "unavailable" };
  }
  // As long as the other pages wait for a check; then "Couldn’t check this link." with Try again.
  const deadline = AbortSignal.timeout(STILL_LOADING_DELAY_MS);
  const response = await postOwner("/owner/sign-in-help/preview", { token }, signal ? AbortSignal.any([signal, deadline]) : deadline);
  if (response.status !== 200) {
    return (await refusal(response)) ?? { kind: "failed" };
  }
  const body = (await response.json()) as { signInName?: unknown };
  return { kind: "form", signInName: typeof body.signInName === "string" ? body.signInName : null };
}

export function SignInHelpFlow() {
  const token = useRef("");
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    const { hash, pathname, search } = window.location;
    if (hash) {
      token.current = new URLSearchParams(hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", pathname + search);
    }
    const request = new AbortController();
    preview(token.current, request.signal).then(
      (next) => {
        if (!request.signal.aborted) { setScreen(next); }
      },
      () => {
        if (!request.signal.aborted) { setScreen({ kind: "failed" }); }
      }
    );
    return () => request.abort();
  }, []);

  async function retry() {
    setScreen({ kind: "loading" });
    try {
      setScreen(await preview(token.current));
    } catch {
      setScreen({ kind: "failed" });
    }
  }

  async function choose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || screen.kind !== "form") { return; }
    setBusy(true);
    setProblem("");
    const newPassword = new FormData(event.currentTarget).get("newPassword");
    try {
      const response = await postOwner("/owner/sign-in-help/use", { token: token.current, newPassword });
      if (response.status === 200) {
        token.current = "";
        setScreen({ kind: "done", signInName: screen.signInName });
        return;
      }
      const refused = await refusal(response.clone());
      if (refused) {
        setScreen(refused);
        return;
      }
      const body = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
      setProblem(typeof body?.error?.message === "string" ? body.error.message : "Couldn’t set the new password. Try again.");
    } catch {
      setProblem("Couldn’t set the new password. Try again.");
    } finally {
      setBusy(false);
    }
  }

  switch (screen.kind) {
    case "loading":
      return (
        <TaskPage title="Choose a new password">
          <BoundedLoading>
            <p role="status">Checking your link…</p>
          </BoundedLoading>
        </TaskPage>
      );
    case "unavailable":
      return (
        <TaskPage title={LINK_UNAVAILABLE}>
          <Link href="/owner/login" prefetch={false}>
            Sign in
          </Link>
        </TaskPage>
      );
    case "other-browser":
    case "address-changed": {
      // One way on from here: the recovery code when the person has one, otherwise the Forgot password page's
      // other ways. Trying again in this browser cannot work.
      const sentence = screen.hasRecoveryCode
        ? (screen.kind === "other-browser" ? LINK_OTHER_BROWSER : LINK_ADDRESS_CHANGED)
        : (screen.kind === "other-browser" ? LINK_OTHER_BROWSER_NO_CODE : LINK_ADDRESS_CHANGED_NO_CODE);
      return (
        <TaskPage title="Choose a new password">
          <p role="status">{sentence}</p>
          <Link href="/owner/recover" prefetch={false}>
            {screen.hasRecoveryCode ? LINK_USE_RECOVERY_CODE : LINK_OTHER_WAYS}
          </Link>
        </TaskPage>
      );
    }
    case "signed-in":
      return (
        <TaskPage title={LINK_SIGNED_IN}>
          <Link href="/" prefetch={false}>
            Back to DataConnect
          </Link>
        </TaskPage>
      );
    case "failed":
      return <TaskPage submit={<Button onClick={() => void retry()}>Try again</Button>} title="Couldn’t check this link." />;
    case "done":
      return (
        <TaskPage
          intro={screen.signInName ? `Sign in as ${screen.signInName} with your new password.` : "Sign in with your new password."}
          submit={
            <Link className={buttonClass({ tone: "filled" })} href="/owner/login" prefetch={false} replace>
              Sign in
            </Link>
          }
          title="Your new password is set"
        />
      );
    default:
      return (
        <TaskPage intro={LINK_ENDS_SESSIONS} title="Choose a new password">
          <form className="rr-g-form" onSubmit={choose}>
            {screen.signInName ? <p>Your sign-in name is {screen.signInName}.</p> : null}
            <Field id="sign-in-help-new-password" label="New password">
              <IcInput autoComplete="new-password" id="sign-in-help-new-password" name="newPassword" required type="password" />
            </Field>
            {problem ? <p role="alert">{problem}</p> : null}
            <Button disabled={busy} type="submit">
              {busy ? "Saving…" : "Set new password"}
            </Button>
          </form>
        </TaskPage>
      );
  }
}
