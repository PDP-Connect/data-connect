// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button, buttonClass } from "../(console)/components/button.tsx";
import { CopyField } from "../(console)/components/copy-field.tsx";
import { Field } from "../(console)/components/field.tsx";
import { HouseholdPrivacy } from "../(console)/components/household-privacy.tsx";
import { TaskPage } from "../(console)/components/page-kinds.tsx";

interface Invite {
  invitedBy: string;
  name: string;
}
type PreviewScreen =
  | { kind: "unavailable" | "preview-failed" }
  | { kind: "signed-in"; name: string | null }
  | { kind: "intro"; invite: Invite };

type Screen =
  | PreviewScreen
  | { kind: "loading" }
  | { kind: "method"; invite: Invite }
  | { kind: "password"; invite: Invite }
  | { kind: "recovery"; code: string; signedIn: boolean };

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

/** Who is signed in here, for the guard page. Only a signed-in caller gets an answer; any failure leaves the name out. */
async function signedInName(signal?: AbortSignal): Promise<string | null> {
  try {
    const response = await fetch("/owner/sessions?view=account", {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const { name } = await response.json();
    return typeof name === "string" && name.trim() ? name : null;
  } catch {
    return null;
  }
}

async function previewInvite(token: string, signal?: AbortSignal): Promise<PreviewScreen> {
  if (!token) {
    return { kind: "unavailable" };
  }
  const response = await postOwner("/owner/invite/preview", { token }, signal);
  if (response.status !== 200) {
    const { error } = await response.json();
    if (error?.code === "already_signed_in") {
      return { kind: "signed-in", name: await signedInName(signal) };
    }
    if (error?.code === "invite_unavailable" || error?.code === "owner_auth_disabled") {
      return { kind: "unavailable" };
    }
    return { kind: "preview-failed" };
  }
  const { name, invitedBy } = await response.json();
  if (typeof name !== "string" || typeof invitedBy !== "string") {
    return { kind: "preview-failed" };
  }
  return { kind: "intro", invite: { name, invitedBy } };
}

export function InviteFlow() {
  const token = useRef("");
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [provider, setProvider] = useState<ProviderChoice>({ kind: "unavailable" });
  const providerRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const { hash, pathname, search } = window.location;
    if (hash) {
      token.current = new URLSearchParams(hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", pathname + search);
    }
    const request = new AbortController();
    previewInvite(token.current, request.signal).then(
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
    setScreen({ kind: "loading" });
    try {
      setScreen(await previewInvite(token.current));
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
    try {
      const response = await postOwner("/owner/invite/accept", {
        token: token.current,
        name: fields.get("name"),
        signInName: fields.get("signInName"),
        password: fields.get("password"),
      });
      if (response.status !== 201) {
        const { error } = await response.json();
        switch (error?.code) {
          case "already_signed_in":
            setScreen({ kind: "signed-in", name: await signedInName() });
            return;
          case "invite_unavailable":
          case "owner_auth_disabled":
            token.current = "";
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
      token.current = "";
      setScreen({ kind: "recovery", code: recoveryCode, signedIn });
    } catch {
      setProblem("Couldn’t confirm that you joined. Try again, or sign in if you already joined.");
    } finally {
      setBusy(false);
    }
  }

  switch (screen.kind) {
    case "loading":
      return (
        <TaskPage title="Invitation">
          <p role="status">Checking your invitation…</p>
        </TaskPage>
      );
    case "unavailable":
      return (
        <TaskPage intro="Ask the person who invited you for a new one." title="This invite can’t be used any more.">
          <div className="rr-g-stack">
            <p>If you refreshed this page, reopen the original link first.</p>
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
          intro="Sign out to accept this invite."
          submit={
            <Button disabled={busy} onClick={signOut}>
              {busy ? "Signing out…" : "Sign out"}
            </Button>
          }
          title={screen.name ? `You’re signed in as ${screen.name}.` : "You’re already signed in."}
        >
          {problem ? <p role="alert">{problem}</p> : null}
        </TaskPage>
      );
    case "intro":
      return (
        <TaskPage
          intro="Your own private copy of your data from the services you use."
          submit={<Button onClick={() => chooseSignIn(screen.invite)}>Continue</Button>}
          title={<>{screen.invite.invitedBy} invited you to DataConnect.</>}
        >
          <HouseholdPrivacy admin={screen.invite.invitedBy} />
        </TaskPage>
      );
    case "method":
      return (
        <TaskPage
          intro={provider.kind === "available" ? "Use a sign-in service your home already uses, or set a password." : undefined}
          title="How do you want to sign in?"
        >
          <div className="rr-g-stack">
            {provider.kind === "available" ? (
              <form action="/owner/provider/invite" method="post">
                <input name="_csrf" type="hidden" value={provider.csrfToken} />
                <input name="token" type="hidden" value={token.current} />
                <button className={buttonClass({ tone: "filled" })} type="submit">
                  Continue with {provider.label}
                </button>
              </form>
            ) : provider.kind === "failed" ? (
              <div className="rr-g-stack">
                <p role="status">Couldn’t check whether a sign-in service is set up.</p>
                <Button onClick={() => void readProvider()}>Try again</Button>
              </div>
            ) : provider.kind === "loading" ? (
              <p role="status">Checking for a sign-in service…</p>
            ) : null}
            <Button
              onClick={() => makePassword(screen.invite)}
              tone={provider.kind === "available" ? "outlined" : "filled"}
            >
              Set a password
            </Button>
          </div>
        </TaskPage>
      );
    case "password":
      return (
        <TaskPage title="Set a password">
          <form className="rr-g-form" onSubmit={accept}>
            <Field id="invite-name" label="Name">
              <input autoComplete="name" defaultValue={screen.invite.name} id="invite-name" name="name" required />
            </Field>
            <Field help="You’ll type this to sign in." id="invite-sign-in-name" label="Sign-in name">
              <input
                autoCapitalize="none"
                autoComplete="username"
                id="invite-sign-in-name"
                name="signInName"
                required
                spellCheck={false}
              />
            </Field>
            <Field id="invite-password" label="Password">
              <input autoComplete="new-password" id="invite-password" name="password" required type="password" />
            </Field>
            {problem ? <p role="alert">{problem}</p> : null}
            <Button disabled={busy} type="submit">
              {busy ? "Joining…" : "Continue"}
            </Button>
          </form>
        </TaskPage>
      );
    default:
      return <SaveRecoveryCode code={screen.code} signedIn={screen.signedIn} />;
  }
}

function SaveRecoveryCode({ code, signedIn }: { code: string; signedIn: boolean }) {
  const [saved, setSaved] = useState(false);
  return (
    <TaskPage
      intro="If you lose your password and have no device still signed in, you’ll need this code."
      submit={
        saved ? (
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
        <p>You can download a copy of your data any time from Settings.</p>
      </div>
    </TaskPage>
  );
}
