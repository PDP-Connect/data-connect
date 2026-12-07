// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button, buttonClass } from "../(console)/components/button.tsx";
import { Field } from "../(console)/components/field.tsx";
import { HouseholdPrivacy, type KitScope } from "../(console)/components/household-privacy.tsx";
import { TaskPage } from "../(console)/components/page-kinds.tsx";
import { type CopyOutcome, copyFailureLine, copyText } from "../(console)/settings/copy-text.ts";

const isKitScope = (value: unknown): value is KitScope =>
  value === "none" || value === "unreadable" || value === "saved-sign-ins" || value === "saved-sign-ins-and-data";

interface Invite {
  /** Seconds since the epoch, as the server sends it. */
  expiresAt: number;
  invitedBy: string;
  /** What the server's recovery kit could unlock: nothing, the saved sign-ins, or those and the stored data. */
  kit: KitScope;
  name: string;
}

/**
 * The link's token comes in the address fragment, which never reaches a server. The page keeps it for
 * this tab only, so a refresh finds the same invite: only a joined person, or a link the server calls
 * unavailable, ends it. It is never kept beyond the tab, and never the recovery code.
 *
 * A link's token is kept only once the server has answered for it with anything but "unavailable", so
 * opening a made-up link never replaces the saved invite; a link whose address has the token part but
 * no token clears it.
 */
const TOKEN_KEY = "dataconnect-invite-token";
function rememberToken(token: string) {
  try {
    window.sessionStorage.setItem(TOKEN_KEY, token);
  } catch {
    // A browser without tab storage loses the invite on refresh, as before.
  }
}
function rememberedToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}
/**
 * The invite the tab sent to the sign-in service. The service's pages are the server's own, so the tab
 * cannot see how that ends; it learns it from the next time this page asks and finds the person signed
 * in. Until then the invite stays saved, so Back or a navigation that failed finds it again.
 */
const PROVIDER_SENT_KEY = "dataconnect-invite-provider-token";
function sentToProvider(token?: string): string {
  try {
    if (token !== undefined) window.sessionStorage.setItem(PROVIDER_SENT_KEY, token);
    return window.sessionStorage.getItem(PROVIDER_SENT_KEY) ?? "";
  } catch {
    return "";
  }
}
/** Forget the saved invite; with `only`, just when the saved one is that token. */
function forgetToken(only?: string) {
  try {
    if (only !== undefined && window.sessionStorage.getItem(TOKEN_KEY) !== only) return;
    window.sessionStorage.removeItem(TOKEN_KEY);
    if (only === undefined || window.sessionStorage.getItem(PROVIDER_SENT_KEY) === only) window.sessionStorage.removeItem(PROVIDER_SENT_KEY);
  } catch {
    // Nothing was kept.
  }
}

/** A sign-in name to start from: the first word of the name, lower case, in the letters the server accepts. */
export function suggestSignInName(name: string): string {
  const first = name.trim().split(/\s+/u)[0] ?? "";
  const plain = first
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/gu, "")
    .replace(/^[^a-z0-9]+/u, "")
    .slice(0, 32);
  return plain.length >= 2 ? plain : "";
}

/** How long the first page waits to learn whether a sign-in service is set up. */
const PROVIDER_LOOKUP_MS = 5000;

function expiryLine(expiresAt: number): string {
  return `This invite expires on ${new Date(expiresAt * 1000).toLocaleDateString(undefined, { dateStyle: "long" })}.`;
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
  const { name, invitedBy, expiresAt, recoveryKit } = await response.json();
  // A scope the page does not know is a failed preview: the page never guesses what the backup key can open.
  if (typeof name !== "string" || typeof invitedBy !== "string" || typeof expiresAt !== "number" || !isKitScope(recoveryKit)) {
    return { kind: "preview-failed" };
  }
  return { kind: "intro", invite: { name, invitedBy, expiresAt, kit: recoveryKit } };
}

/**
 * Ask the server about a token, then keep it for a refresh unless the server says it is unavailable.
 * A person who is signed in after this tab sent that token to the sign-in service has joined with it,
 * so that token ends too; a signed-in person who sent nothing keeps it (an admin trying their own link).
 */
async function previewAndRemember(token: string, signal?: AbortSignal): Promise<PreviewScreen> {
  const result = await previewInvite(token, signal);
  if (token && !signal?.aborted) {
    if (result.kind === "unavailable" || (result.kind === "signed-in" && sentToProvider() === token)) forgetToken(token);
    else rememberToken(token);
  }
  return result;
}

export function InviteFlow() {
  // The invite token is state: the hidden field of the provider form renders from it. The ref only holds
  // what the effect read from the address, because a development re-run of the effect finds it already cleared.
  const [token, setToken] = useState("");
  const tokenFromAddress = useRef("");
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [provider, setProvider] = useState<ProviderChoice>({ kind: "unavailable" });
  const providerRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    const { hash, pathname, search } = window.location;
    if (hash) {
      tokenFromAddress.current = new URLSearchParams(hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", pathname + search);
      // An address that names a token but has none ends the saved invite.
      if (!token.current) forgetToken();
    } else {
      token.current = rememberedToken();
    }
    setToken(tokenFromAddress.current);
    const request = new AbortController();
<<<<<<< HEAD
    previewAndRemember(token.current, request.signal).then(
=======
    previewInvite(tokenFromAddress.current, request.signal).then(
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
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

  async function readProvider(): Promise<ProviderChoice | null> {
    providerRequest.current?.abort();
    const request = new AbortController();
    providerRequest.current = request;
    setProvider({ kind: "loading" });
    // A lookup that never answers must not hold the person on the first page: it ends as a failed lookup.
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<ProviderChoice>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        request.abort();
        resolve({ kind: "failed" });
      }, PROVIDER_LOOKUP_MS);
    });
    const result = await Promise.race([availableProvider(request.signal), timeout]);
    clearTimeout(timer);
    if (request.signal.aborted && !timedOut) return null;
    setProvider(result);
    return result;
  }

  /** The method step is only worth showing when there is a sign-in service to choose; otherwise it is the password step. */
  async function chooseSignIn(invite: Invite) {
    if (busy) return;
    setBusy(true);
    const result = await readProvider();
    setBusy(false);
    if (result) setScreen({ kind: result.kind === "unavailable" ? "password" : "method", invite });
  }

  async function retryProvider(invite: Invite) {
    const result = await readProvider();
    if (result?.kind === "unavailable") setScreen({ kind: "password", invite });
  }

  function makePassword(invite: Invite) {
    providerRequest.current?.abort();
    setScreen({ kind: "password", invite });
  }

  async function retryPreview() {
    setScreen({ kind: "loading" });
    try {
<<<<<<< HEAD
      setScreen(await previewAndRemember(token.current));
=======
      setScreen(await previewInvite(token));
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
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
        token,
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
<<<<<<< HEAD
            forgetToken(token.current);
            token.current = "";
=======
            setToken("");
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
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
<<<<<<< HEAD
      forgetToken(token.current);
      token.current = "";
=======
      setToken("");
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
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
        <TaskPage intro="Ask the person who invited you for a new one." title="This invite can’t be used any more">
          <Link href="/owner/login" prefetch={false}>
            Sign in
          </Link>
        </TaskPage>
      );
    case "preview-failed":
      return (
        <TaskPage submit={<Button onClick={retryPreview}>Try again</Button>} title="Couldn’t check this invitation" />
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
          title={screen.name ? `You’re signed in as ${screen.name}` : "You’re already signed in"}
        >
          {problem ? <p role="alert">{problem}</p> : null}
        </TaskPage>
      );
    case "intro":
      return (
        <TaskPage
          intro="Your own private copy of your data from the services you use."
          submit={<Button disabled={busy} onClick={() => void chooseSignIn(screen.invite)}>
              {busy ? "Checking…" : "Continue"}
            </Button>}
          title={<>{screen.invite.invitedBy} invited you to DataConnect</>}
        >
<<<<<<< HEAD
          <p>{expiryLine(screen.invite.expiresAt)}</p>
          <HouseholdPrivacy admin={screen.invite.invitedBy} kit={screen.invite.kit} />
=======
          <HouseholdPrivacy>
            <p>Whoever controls the server could get at what it stores.</p>
          </HouseholdPrivacy>
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
        </TaskPage>
      );
    case "method":
      return (
        <TaskPage
          intro={provider.kind === "available" ? "Use a sign-in service your home already uses, or set a password." : undefined}
          title="Choose how you’ll sign in"
        >
          <div className="rr-g-stack">
            {provider.kind === "available" ? (
<<<<<<< HEAD
              <form action="/owner/provider/invite" method="post" onSubmit={() => sentToProvider(token.current)}>
                <input name="_csrf" type="hidden" value={provider.csrfToken} />
                <input name="token" type="hidden" value={token.current} />
                <button className={buttonClass({ tone: "filled" })} type="submit">
                  Continue with {provider.label}
                </button>
              </form>
            ) : provider.kind === "failed" ? (
              <div className="rr-g-stack">
                <p role="status">Couldn’t check whether a sign-in service is set up.</p>
                <Button onClick={() => void retryProvider(screen.invite)}>Try again</Button>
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
=======
              <>
                <form action="/owner/provider/invite" method="post">
                  <input name="_csrf" type="hidden" value={provider.csrfToken} />
                  <input name="token" type="hidden" value={token} />
                  <button className={buttonClass({ tone: "filled" })} type="submit">
                    Continue with {provider.label}
                  </button>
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
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
          </div>
        </TaskPage>
      );
    case "password":
      return (
        <TaskPage title="Your name and password">
          <PasswordForm accept={accept} busy={busy} invite={screen.invite} problem={problem} />
        </TaskPage>
      );
    default:
      return <SaveRecoveryCode code={screen.code} signedIn={screen.signedIn} />;
  }
}

/** Name, sign-in name (started from the name), and a password with its rule stated first. */
function PasswordForm({
  accept,
  busy,
  invite,
  problem,
}: {
  accept: (event: FormEvent<HTMLFormElement>) => void;
  busy: boolean;
  invite: Invite;
  problem: string;
}) {
  const [show, setShow] = useState(false);
  return (
    <form className="rr-g-form" onSubmit={accept}>
      <Field id="invite-name" label="Name">
        <input autoComplete="name" defaultValue={invite.name} id="invite-name" name="name" required />
      </Field>
      <Field help="You’ll type this to sign in." id="invite-sign-in-name" label="Sign-in name">
        <input
          autoCapitalize="none"
          autoComplete="username"
          defaultValue={suggestSignInName(invite.name)}
          id="invite-sign-in-name"
          name="signInName"
          required
          spellCheck={false}
        />
      </Field>
      <Field help={PASSWORD_RULE} id="invite-password" label="Password">
        <input
          autoComplete="new-password"
          id="invite-password"
          name="password"
          required
          type={show ? "text" : "password"}
        />
      </Field>
      <label className="rr-g-check">
        <input checked={show} onChange={(event) => setShow(event.currentTarget.checked)} type="checkbox" /> Show password
      </label>
      {problem ? <p role="alert">{problem}</p> : null}
      <Button disabled={busy} type="submit">
        {busy ? "Joining…" : "Continue"}
      </Button>
    </form>
  );
}

/** The server's rule (OWNER_PASSWORD_MIN_LENGTH and its common-password list), said before any refusal. */
const PASSWORD_RULE = "Use at least 15 characters. Common passwords are not allowed.";

function SaveRecoveryCode({ code, signedIn }: { code: string; signedIn: boolean }) {
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState<CopyOutcome | null>(null);
  const failure = copied ? copyFailureLine(copied) : null;
  return (
    <TaskPage
      intro="If you lose your password and have no device still signed in, you’ll need this code. This is the only time this code is shown."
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
        <div className="rr-g-copy">
          <span className="sr-only">Recovery code: </span>
          <code className="rr-g-copy__value">{code}</code>
        </div>
        <div className="rr-g-buttons">
          <Button onClick={() => void copyText(code).then(setCopied)} tone="outlined">
            {copied === "copied" ? "Copied" : "Copy"}
          </Button>
          <a
            className={buttonClass({ tone: "outlined" })}
            download="dataconnect-recovery-code.txt"
            href={`data:text/plain;charset=utf-8,${encodeURIComponent(`${code}\n`)}`}
          >
            Download as a file
          </a>
        </div>
        {failure ? <p role="status">{failure}</p> : null}
        <label className="rr-g-check">
          <input checked={saved} onChange={(event) => setSaved(event.currentTarget.checked)} type="checkbox" /> I saved it
        </label>
      </div>
    </TaskPage>
  );
}
