// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { IcInput } from "@pdpp/brand-react";
import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { BoundedLoading, STILL_LOADING_DELAY_MS } from "../(console)/components/bounded-loading.tsx";
import { Button, buttonClass } from "../(console)/components/button.tsx";
import { CopyField } from "../(console)/components/copy-field.tsx";
import { Field } from "../(console)/components/field.tsx";
import { HouseholdPrivacy } from "../(console)/components/household-privacy.tsx";
import { TaskPage } from "../(console)/components/page-kinds.tsx";
import {
  helpOnSentences,
  JOIN_HELP_FAILED,
  joinHelpLabel,
} from "../(console)/settings/sign-in-help/sign-in-help-words.ts";
import { turnSignInHelp } from "../(console)/settings/sign-in-help/turn-sign-in-help.ts";
import { useViewerTimeZone } from "../(console)/explore/use-viewer-time-zone.ts";
import { personDateWithYear, personDay } from "../(console)/history/day-cut.ts";
import { usePersonDate } from "../(console)/history/person-date-context.tsx";

interface Invite {
  expiresAt: number | null;
  /** Null when the person who invited them has not set a name yet. */
  invitedBy: string | null;
  name: string;
}
type PreviewScreen =
  | { kind: "unavailable" | "signed-in" | "preview-failed" }
  | { kind: "intro"; invite: Invite };

type Screen =
  | PreviewScreen
  | { kind: "loading" | "previewing" }
  | { kind: "method"; invite: Invite }
  | { kind: "password"; invite: Invite }
  | { kind: "recovery"; code: string; signedIn: boolean; invitedBy: string | null; hasPassword: boolean };

type ProviderChoice =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "failed" }
  | { kind: "available"; label: string; csrfToken: string };

function postOwner(
  path: "/owner/invite/preview" | "/owner/invite/accept" | "/owner/logout",
  body: object,
  signal?: AbortSignal
) {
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

async function availableProvider(signal?: AbortSignal): Promise<ProviderChoice> {
  try {
    const response = await fetch("/owner/provider", {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (!response.ok) {
      let expectedCode: string | null = null;
      if (response.status === 404) expectedCode = "provider_origin_unconfigured";
      if (response.status === 400) expectedCode = "provider_origin_mismatch";
      if (!expectedCode) return { kind: "failed" };
      const body = await response.json();
      return body?.error?.code === expectedCode ? { kind: "unavailable" } : { kind: "failed" };
    }
    const body = await response.json();
    if (body?.provider === null) return { kind: "unavailable" };
    if (typeof body?.provider?.label !== "string" || !body.provider.label.trim()) return { kind: "failed" };
    if (typeof body.csrfToken !== "string" || !body.csrfToken) return { kind: "failed" };
    return { kind: "available", label: body.provider.label, csrfToken: body.csrfToken };
  } catch {
    return { kind: "failed" };
  }
}

async function previewInvite(token: string, signal?: AbortSignal): Promise<PreviewScreen> {
  if (!token) {
    return { kind: "unavailable" };
  }
  const deadline = AbortSignal.timeout(STILL_LOADING_DELAY_MS);
  const response = await postOwner("/owner/invite/preview", { token }, signal ? AbortSignal.any([signal, deadline]) : deadline);
  if (response.status !== 200) {
    const { error } = await response.json();
    if (error?.code === "already_signed_in") {
      return { kind: "signed-in" };
    }
    if (error?.code === "invite_unavailable" || error?.code === "owner_auth_disabled") {
      return { kind: "unavailable" };
    }
    return { kind: "preview-failed" };
  }
  const { name, invitedBy, expiresAt } = await response.json();
  if (typeof name !== "string" || !(typeof invitedBy === "string" || invitedBy === null)) {
    return { kind: "preview-failed" };
  }
  const expiry = typeof expiresAt === "number" && Number.isFinite(new Date(expiresAt * 1000).getTime())
    ? expiresAt
    : null;
  return { kind: "intro", invite: { name, invitedBy, expiresAt: expiry } };
}

export function InviteFlow() {
  const zone = useViewerTimeZone(0);
  const { language } = usePersonDate();
  // The invite token is state: the hidden field of the provider form renders from it. The ref only holds
  // what the effect read from the address, because a development re-run of the effect finds it already cleared.
  const [token, setToken] = useState("");
  const tokenFromAddress = useRef("");
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [provider, setProvider] = useState<ProviderChoice>({ kind: "unavailable" });
  const providerRequest = useRef<AbortController | null>(null);
  // Kept only until the recovery-code step, where turning on admin help asks for it (it is her password, just typed).
  const chosenPassword = useRef("");

  useEffect(() => {
    const { hash, pathname, search } = window.location;
    if (hash) {
      tokenFromAddress.current = new URLSearchParams(hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", pathname + search);
    }
    setToken(tokenFromAddress.current);
    setScreen({ kind: "previewing" });
    const request = new AbortController();
    previewInvite(tokenFromAddress.current, request.signal).then(
      (next) => {
        if (!request.signal.aborted) {
          setScreen(next);
        }
      },
      () => {
        if (!request.signal.aborted) {
          setScreen({ kind: "preview-failed" });
        }
      }
    );
    return () => {
      request.abort();
      providerRequest.current?.abort();
    };
  }, []);

  async function readProvider() {
    providerRequest.current?.abort();
    const request = new AbortController();
    providerRequest.current = request;
    setProvider({ kind: "loading" });
    const result = await availableProvider(request.signal);
    if (request.signal.aborted) return;
    setProvider(result);
  }

  function chooseSignIn(invite: Invite) {
    setScreen({ kind: "method", invite });
    void readProvider();
  }

  function makePassword(invite: Invite) {
    providerRequest.current?.abort();
    setScreen({ kind: "password", invite });
  }

  async function retryPreview() {
    setScreen({ kind: "previewing" });
    try {
      setScreen(await previewInvite(token));
    } catch {
      setScreen({ kind: "preview-failed" });
    }
  }

  async function signOut() {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem("");
    try {
      const response = await postOwner("/owner/logout", {});
      if (response.status !== 204) {
        throw new Error("Sign-out failed");
      }
      await retryPreview();
    } catch {
      setProblem("Couldn’t sign out. Try again.");
    } finally {
      setBusy(false);
    }
  }

  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem("");
    const fields = new FormData(event.currentTarget);
    const invitedBy = screen.kind === "password" ? screen.invite.invitedBy : null;
    try {
      const response = await postOwner("/owner/invite/accept", {
        token,
        name: fields.get("name"),
        signInName: fields.get("signInName"),
        password: fields.get("password"),
      });
      if (response.status !== 201) {
        const { error } = await response.json();
        switch (error?.code) {
          case "already_signed_in":
            setScreen({ kind: "signed-in" });
            return;
          case "invite_unavailable":
          case "owner_auth_disabled":
            setToken("");
            setScreen({ kind: "unavailable" });
            return;
          case "sign_in_name_taken":
          case "invalid_invite_profile":
          case "owner_password_too_short":
          case "owner_password_too_common":
            if (typeof error.message === "string") {
              setProblem(error.message);
              return;
            }
            break;
          default:
            break;
        }
        throw new Error("Invite acceptance failed");
      }
      const { recoveryCode, signedIn } = await response.json();
      if (typeof recoveryCode !== "string" || typeof signedIn !== "boolean") {
        throw new Error("Invalid invite acceptance");
      }
      setToken("");
      const password = fields.get("password");
      chosenPassword.current = typeof password === "string" ? password : "";
      setScreen({ kind: "recovery", code: recoveryCode, signedIn, invitedBy, hasPassword: chosenPassword.current !== "" });
    } catch {
      setProblem("Couldn’t confirm that you joined. Try again, or sign in if you already joined.");
    } finally {
      setBusy(false);
    }
  }

  switch (screen.kind) {
    case "loading":
    case "previewing": {
      const progress = <p role="status">Checking your invitation…</p>;
      return (
        <TaskPage title="Invitation">
          {screen.kind === "loading" ? <BoundedLoading>{progress}</BoundedLoading> : progress}
        </TaskPage>
      );
    }
    case "unavailable":
      return (
        <TaskPage title="This invite can’t be used any more.">
          <div className="rr-g-stack">
            <p>If you refreshed this page, reopen the original link.</p>
            <p>Ask the person who invited you for a new one if it still doesn’t work.</p>
            <Link href="/owner/login" prefetch={false}>
              Sign in
            </Link>
          </div>
        </TaskPage>
      );
    case "preview-failed":
      return (
        <TaskPage submit={<Button onClick={retryPreview}>Try again</Button>} title="Couldn’t check this invitation." />
      );
    case "signed-in":
      return (
        <TaskPage
          intro="This invite is for someone else. Send them the link, or sign out to use it yourself."
          submit={
            <div className="rr-g-buttons">
              <Link className={buttonClass({ tone: "filled" })} href="/" prefetch={false}>
                Back to DataConnect
              </Link>
              <Button disabled={busy} onClick={signOut} tone="outlined">
                {busy ? "Signing out…" : "Sign out"}
              </Button>
            </div>
          }
          title="You’re already signed in."
        >
          {problem ? <p role="alert">{problem}</p> : null}
        </TaskPage>
      );
    case "intro":
      return (
        <TaskPage
          intro="Your own private copy of your data from the services you use."
          submit={<Button onClick={() => chooseSignIn(screen.invite)}>Continue</Button>}
          title={
            screen.invite.invitedBy === null ? (
              "You are invited to DataConnect."
            ) : (
              <>{screen.invite.invitedBy} invited you to DataConnect.</>
            )
          }
        >
          {screen.invite.expiresAt === null ? null : (
            <p>This invite expires on {personDateWithYear(personDay(screen.invite.expiresAt * 1000, zone), language, true)}.</p>
          )}
          <HouseholdPrivacy>
            <p>Whoever controls the server could get at what it stores.</p>
          </HouseholdPrivacy>
        </TaskPage>
      );
    case "method":
      return (
        <TaskPage title="Choose how you’ll sign in">
          <div className="rr-g-stack">
            {provider.kind === "available" ? (
              <>
                <form action="/owner/provider/invite" method="post">
                  <input name="_csrf" type="hidden" value={provider.csrfToken} />
                  <input name="token" type="hidden" value={token} />
                  <Button tone="filled" type="submit">
                    Continue with {provider.label}
                  </Button>
                </form>
                <Button onClick={() => makePassword(screen.invite)} tone="outlined">
                  Set a password
                </Button>
              </>
            ) : (
              <>
                {provider.kind === "failed" ? (
                  <div className="rr-g-stack">
                    <p role="status">Couldn’t check whether a sign-in service is set up.</p>
                    <Button onClick={() => void readProvider()} tone="outlined">
                      Try again
                    </Button>
                  </div>
                ) : provider.kind === "loading" ? (
                  <p role="status">Checking for a sign-in service…</p>
                ) : null}
                <Button onClick={() => makePassword(screen.invite)}>Set a password</Button>
              </>
            )}
          </div>
        </TaskPage>
      );
    case "password":
      return (
        <TaskPage title="Your name and password">
          <form className="rr-g-form" onSubmit={accept}>
            <Field id="invite-name" label="Name">
              <IcInput autoComplete="name" defaultValue={screen.invite.name} id="invite-name" name="name" required />
            </Field>
            <Field help="You’ll type this to sign in." id="invite-sign-in-name" label="Sign-in name">
              <IcInput
                autoCapitalize="none"
                autoComplete="username"
                id="invite-sign-in-name"
                name="signInName"
                required
                spellCheck={false}
              />
            </Field>
            <Field id="invite-password" label="Password">
              <IcInput autoComplete="new-password" id="invite-password" name="password" required type="password" />
            </Field>
            {problem ? <p role="alert">{problem}</p> : null}
            <Button disabled={busy} type="submit">
              {busy ? "Joining…" : "Continue"}
            </Button>
          </form>
        </TaskPage>
      );
    default:
      return (
        <SaveRecoveryCode
          code={screen.code}
          hasPassword={screen.hasPassword}
          invitedBy={screen.invitedBy}
          passwordRef={chosenPassword}
          signedIn={screen.signedIn}
        />
      );
  }
}

function SaveRecoveryCode({
  code,
  hasPassword,
  invitedBy,
  passwordRef,
  signedIn,
}: {
  code: string;
  hasPassword: boolean;
  /** Null when the inviter is no longer known: help is not offered then, since it would name nobody. */
  invitedBy: string | null;
  passwordRef: { current: string };
  signedIn: boolean;
}) {
  const [saved, setSaved] = useState(false);
  // Off unless she ticks it (DESIGN-DRAFT3 §B). Offered only while she is signed in as herself, with the password she just chose.
  const [help, setHelp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const helper = signedIn && hasPassword ? invitedBy : null;
  const offerHelp = helper !== null && helper !== "";

  async function continueWithHelp() {
    setBusy(true);
    setProblem("");
    try {
      const turned = await turnSignInHelp(true, passwordRef.current);
      if (!turned.ok) {
        throw new Error("Admin help was not turned on");
      }
      passwordRef.current = "";
      window.location.replace("/");
    } catch {
      setProblem(JOIN_HELP_FAILED);
      setHelp(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <TaskPage
      intro="If you lose your password and have no device still signed in, you’ll need this code. This is the only time this code is shown."
      submit={
        saved && help && offerHelp ? (
          <Button disabled={busy} onClick={() => void continueWithHelp()}>
            {busy ? "Saving…" : "Continue"}
          </Button>
        ) : saved ? (
          <Link
            className={buttonClass({ tone: "filled" })}
            href={signedIn ? "/" : "/owner/login"}
            prefetch={false}
            replace
          >
            Continue
          </Link>
        ) : (
          <Button disabled>Continue</Button>
        )
      }
      title="Save your recovery code"
    >
      <div className="rr-g-stack">
        <CopyField label="Recovery code" value={code} />
        <a
          download="dataconnect-recovery-code.txt"
          href={`data:text/plain;charset=utf-8,${encodeURIComponent(`${code}\n`)}`}
        >
          Download
        </a>
        <label>
          <input checked={saved} onChange={(event) => setSaved(event.currentTarget.checked)} type="checkbox" /> I saved
          it
        </label>
        {offerHelp ? (
          <label>
            <input checked={help} onChange={(event) => setHelp(event.currentTarget.checked)} type="checkbox" />{" "}
            {joinHelpLabel(helper ?? "")}
            {/* This page shows the person's new recovery code, so it exists. */}
            <span className="rr-g-second"> {helpOnSentences({ hasRecoveryCode: true })}</span>
          </label>
        ) : null}
        {problem ? <p role="alert">{problem}</p> : null}
      </div>
    </TaskPage>
  );
}
