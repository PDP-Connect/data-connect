// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { IcInput } from "@pdpp/brand-react";
import { continueWithService } from "pdpp-reference-implementation/sign-in-service-words";
import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { BoundedLoading, STILL_LOADING_DELAY_MS } from "../(console)/components/bounded-loading.tsx";
import { Button, buttonClass } from "../(console)/components/button.tsx";
import { Field } from "../(console)/components/field.tsx";
import { Disclosure } from "../(console)/components/disclosure.tsx";
import { HouseholdDetail, HouseholdPrivacy, type KitScope } from "../(console)/components/household-privacy.tsx";
import { NewPasswordField } from "../(console)/components/new-password-field.tsx";
import { TaskPage } from "../(console)/components/page-kinds.tsx";
import { useViewerTimeZone } from "../(console)/explore/use-viewer-time-zone.ts";
import { personDateWithYear, personDay } from "../(console)/history/day-cut.ts";
import { usePersonDate } from "../(console)/history/person-date-context.tsx";
import { type CopyOutcome, copyFailureLine, copyText } from "../(console)/settings/copy-text.ts";
import {
  helpOnSentences,
  JOIN_HELP_FAILED,
  joinHelpLabel,
} from "../(console)/settings/sign-in-help/sign-in-help-words.ts";
import { turnSignInHelp } from "../(console)/settings/sign-in-help/turn-sign-in-help.ts";

const isKitScope = (value: unknown): value is KitScope =>
  value === "none" || value === "unreadable" || value === "saved-sign-ins" || value === "saved-sign-ins-and-data";

interface Invite {
  /** Seconds since the epoch, as the server sends it; null when it sent none the page can show. */
  expiresAt: number | null;
  /** Null when the person who invited them has not set a name yet. */
  invitedBy: string | null;
  /** What the server's recovery kit could unlock: nothing, the saved sign-ins, or those and the stored data. */
  kit: KitScope;
  name: string;
}

/**
 * The link's token comes in the address fragment, which never reaches a server. The page keeps it for
 * this tab only, so a refresh finds the same invite. Only the server ends it: by calling it unavailable,
 * or by saying, to a browser signed in here, that it is no longer open. It is never kept beyond the tab,
 * and never the recovery code.
 *
 * Opening a link ends any other saved invite at once, so a refresh never shows an earlier invite (on a
 * shared browser, perhaps someone else's) in place of the link that was opened. The new token is kept
 * only once the server has answered for it with anything but "unavailable".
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
/** Forget the saved invite; with `only`, just when the saved one is that token. */
function forgetToken(only?: string) {
  try {
    if (only !== undefined && window.sessionStorage.getItem(TOKEN_KEY) !== only) return;
    window.sessionStorage.removeItem(TOKEN_KEY);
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

type PreviewScreen =
  | { kind: "unavailable" | "preview-failed" }
  /** `inviteEnded`: the server said the invite this tab holds is no longer open (used, cancelled or expired). */
  | { kind: "signed-in"; name: string | null; inviteEnded?: boolean }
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
  // One deadline for the whole check, the name lookup after the preview included: the page never waits past it.
  const deadline = AbortSignal.timeout(STILL_LOADING_DELAY_MS);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const response = await postOwner("/owner/invite/preview", { token }, bounded);
  if (response.status !== 200) {
    const { error } = await response.json();
    if (error?.code === "already_signed_in") {
      // Without a name in time, the page shows the signed-in screen without it.
      return { kind: "signed-in", name: await signedInName(bounded), inviteEnded: error.invite === "ended" };
    }
    if (error?.code === "invite_unavailable" || error?.code === "owner_auth_disabled") {
      return { kind: "unavailable" };
    }
    return { kind: "preview-failed" };
  }
  const { name, invitedBy, expiresAt, recoveryKit } = await response.json();
  // A scope the page does not know is a failed preview: the page never guesses what the backup key can open.
  if (typeof name !== "string" || !(typeof invitedBy === "string" || invitedBy === null) || !isKitScope(recoveryKit)) {
    return { kind: "preview-failed" };
  }
  const expiry = typeof expiresAt === "number" && Number.isFinite(new Date(expiresAt * 1000).getTime())
    ? expiresAt
    : null;
  return { kind: "intro", invite: { name, invitedBy, expiresAt: expiry, kit: recoveryKit } };
}

/**
 * Ask the server about a token, then keep it for a refresh unless the server says it is unavailable, or
 * says to a signed-in browser that it is no longer open (someone joined with it). A signed-in person
 * whose invite is still open keeps it, to sign out and use it; nothing the tab did itself ends it.
 */
async function previewAndRemember(token: string, signal: AbortSignal): Promise<{ screen: PreviewScreen; keepToken: boolean }> {
  const screen = await previewInvite(token, signal);
  const keepToken = Boolean(token) && screen.kind !== "unavailable"
    && !(screen.kind === "signed-in" && screen.inviteEnded === true);
  if (token && !signal.aborted) {
    if (keepToken) rememberToken(token);
    else forgetToken(token);
  }
  return { screen, keepToken };
}

export function InviteFlow() {
  const zone = useViewerTimeZone(0);
  const { language } = usePersonDate();
  // The invite token is state: the hidden field of the provider form renders from it. The ref only holds
  // the first address or tab-storage value, because React may replay the effect after the address is cleared.
  const [token, setToken] = useState("");
  const tokenFromAddress = useRef<string | null>(null);
  const [screen, setScreen] = useState<Screen>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [provider, setProvider] = useState<ProviderChoice>({ kind: "unavailable" });
  const providerRequest = useRef<AbortController | null>(null);
  // Kept only until the recovery-code step, where turning on admin help asks for it (it is her password, just typed).
  const chosenPassword = useRef("");
  /** The one current check of an invite. Starting a check ends the one before, and only the current one may change the page or the tab's saved invite. */
  const previewRequest = useRef<AbortController | null>(null);
  /** The token the page is about now, for a check started by a handler from an earlier render (Try again, sign-out). */
  const currentToken = useRef("");

  /** Ask the server about an invite token: on first load, for a newly opened link, on Try again and after sign-out. */
  function preview(inviteToken: string) {
    previewRequest.current?.abort();
    const current = new AbortController();
    previewRequest.current = current;
    currentToken.current = inviteToken;
    setToken(inviteToken);
    // The preview has its own deadline, so this wait needs no Reload of its own.
    setScreen({ kind: "previewing" });
    return previewAndRemember(inviteToken, current.signal).then(
      (next) => {
        if (current.signal.aborted) return;
        if (!next.keepToken) {
          tokenFromAddress.current = "";
          currentToken.current = "";
          setToken("");
        }
        setScreen(next.screen);
      },
      () => {
        if (!current.signal.aborted) setScreen({ kind: "preview-failed" });
      }
    );
  }

  useEffect(() => {
    /** The token of a link opened in this tab, taken out of the address; null when the address has none. */
    function openedLink(): string | null {
      const { hash, pathname, search } = window.location;
      if (!hash) return null;
      const opened = new URLSearchParams(hash.slice(1)).get("token") ?? "";
      window.history.replaceState(window.history.state, "", pathname + search);
      // The link that was opened is the invite now: any other saved one ends, even if this one can't be used.
      if (rememberedToken() !== opened) forgetToken();
      return opened;
    }
    if (tokenFromAddress.current === null) tokenFromAddress.current = openedLink() ?? rememberedToken();
    void preview(tokenFromAddress.current);
    // A link opened while this page is open changes only the address fragment, so the page is not loaded again:
    // the link that was opened replaces whatever the page showed, as on a first load.
    function onLinkOpened() {
      const opened = openedLink();
      if (opened === null) return;
      tokenFromAddress.current = opened;
      providerRequest.current?.abort();
      setProvider({ kind: "unavailable" });
      setProblem("");
      void preview(opened);
    }
    window.addEventListener("hashchange", onLinkOpened);
    return () => {
      window.removeEventListener("hashchange", onLinkOpened);
      previewRequest.current?.abort();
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

  /** End an invite the server has used up or refused: the tab forgets it, and the page lets go of it if it is still about it. */
  function endInvite(ended: string) {
    forgetToken(ended);
    if (currentToken.current !== ended) return;
    tokenFromAddress.current = "";
    currentToken.current = "";
    setToken("");
  }

  /** The signed-in screen, at once, as the join's refusal says; the name fills in if the lookup answers within the check's deadline. */
  function showSignedIn() {
    const shown: Screen = { kind: "signed-in", name: null };
    setScreen(shown);
    void signedInName(AbortSignal.timeout(STILL_LOADING_DELAY_MS)).then((name) => {
      if (name) setScreen((now) => (now === shown ? { kind: "signed-in", name } : now));
    });
  }

  function retryPreview() {
    return preview(currentToken.current);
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
    // A link opened while this join is on its way starts a newer check. Then a refusal is about an invite the page no
    // longer shows and changes nothing; a join that went through still leads to its recovery code, shown only once.
    const acceptedToken = token;
    const startedUnder = previewRequest.current;
    const superseded = () => previewRequest.current !== startedUnder;
    try {
      const response = await postOwner("/owner/invite/accept", {
        token: acceptedToken,
        name: fields.get("name"),
        signInName: fields.get("signInName"),
        password: fields.get("password"),
      });
      if (response.status !== 201) {
        if (superseded()) return;
        const { error } = await response.json();
        if (superseded()) return;
        switch (error?.code) {
          case "already_signed_in":
            showSignedIn();
            return;
          case "invite_unavailable":
          case "owner_auth_disabled":
            endInvite(acceptedToken);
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
      // The join went through: its recovery code wins over a newer link's check, which stops here.
      previewRequest.current?.abort();
      endInvite(acceptedToken);
      const password = fields.get("password");
      chosenPassword.current = typeof password === "string" ? password : "";
      setScreen({ kind: "recovery", code: recoveryCode, signedIn, invitedBy, hasPassword: chosenPassword.current !== "" });
    } catch {
      if (!superseded()) setProblem("Couldn’t confirm that you joined. Try again, or sign in if you already joined.");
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
        <TaskPage
          intro="Ask the person who invited you for a new one."
          submit={
            <Link className={buttonClass({ tone: "outlined" })} href="/owner/login" prefetch={false}>
              Sign in
            </Link>
          }
          title="This invite can’t be used any more"
        />
      );
    case "preview-failed":
      return (
        <TaskPage submit={<Button onClick={retryPreview}>Try again</Button>} title="Couldn’t check this invitation" />
      );
    case "signed-in":
      // An invite that has ended can't be used by anyone, so signing out would lead nowhere: the way on is DataConnect.
      return (
        <TaskPage
          intro={screen.inviteEnded === true ? "This invite can’t be used any more." : "Sign out to accept this invite."}
          submit={
            <>
              {screen.inviteEnded === true ? (
                <Link className={buttonClass({ tone: "filled" })} href="/" prefetch={false}>
                  Back to DataConnect
                </Link>
              ) : (
                <>
                  {/* Both actions take the full line below sm, at one width (F29): the submit
                      styles only stretch a filled button below 560px, so without this the two
                      disagreed between 561px and sm. */}
                  <Button className="max-sm:w-full" disabled={busy} onClick={signOut} tone="filled">
                    {busy ? "Signing out…" : "Sign out"}
                  </Button>
                  <Link className={buttonClass({ tone: "outlined", className: "max-sm:w-full" })} href="/" prefetch={false}>
                    Back to DataConnect
                  </Link>
                </>
              )}
            </>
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
          title={
            screen.invite.invitedBy === null ? (
              "You are invited to DataConnect"
            ) : (
              <>{screen.invite.invitedBy} invited you to DataConnect</>
            )
          }
        >
          {screen.invite.expiresAt === null ? null : (
            <p>This invite expires on {personDateWithYear(personDay(screen.invite.expiresAt * 1000, zone), language, true)}.</p>
          )}
          <HouseholdPrivacy admin={screen.invite.invitedBy ?? undefined}>
            <Disclosure label="What that means">
              <HouseholdDetail admin={screen.invite.invitedBy ?? undefined} kit={screen.invite.kit} />
            </Disclosure>
          </HouseholdPrivacy>
        </TaskPage>
      );
    case "method":
      return (
        <TaskPage
          intro={provider.kind === "available" ? `Sign in with ${provider.label}, or set a password.` : undefined}
          title="How do you want to sign in?"
        >
          <div className="rr-g-stack">
            {provider.kind === "available" ? (
              <>
                <form action="/owner/provider/invite" method="post">
                  <input name="_csrf" type="hidden" value={provider.csrfToken} />
                  <input name="token" type="hidden" value={token} />
                  <Button tone="filled" type="submit">
                    {continueWithService(provider.label)}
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
                    <Button onClick={() => void retryProvider(screen.invite)} tone="outlined">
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
        <TaskPage title="Set a password">
          <PasswordForm accept={accept} busy={busy} invite={screen.invite} problem={problem} />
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

/** Name, sign-in name (started from the name), and a new password with the least the server accepts. */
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
  return (
    <form className="rr-g-form" onSubmit={accept}>
      <Field id="invite-name" label="Name">
        <IcInput autoComplete="name" defaultValue={invite.name} id="invite-name" name="name" required />
      </Field>
      <Field help="You’ll type this to sign in." id="invite-sign-in-name" label="Sign-in name">
        <IcInput
          autoCapitalize="none"
          autoComplete="username"
          defaultValue={suggestSignInName(invite.name)}
          id="invite-sign-in-name"
          name="signInName"
          required
          spellCheck={false}
        />
      </Field>
      <NewPasswordField id="invite-password" label="Password" name="password" required />
      {problem ? <p role="alert">{problem}</p> : null}
      <Button disabled={busy} type="submit">
        {busy ? "Joining…" : "Continue"}
      </Button>
    </form>
  );
}

/** The tick that lets the person on, and the line above a greyed Continue that says to tick it. */
const SAVED_LABEL = "I saved it";
const SAVED_FIRST = `Tick “${SAVED_LABEL}” first.`;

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
  const [copied, setCopied] = useState<CopyOutcome | null>(null);
  const failure = copied ? copyFailureLine(copied) : null;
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
      intro="If you lose your password and have no device still signed in, you’ll need this code."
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
          <div className="rr-g-stack">
            <p className="rr-g-second">{SAVED_FIRST}</p>
            <Button className="max-sm:w-full" disabled>Continue</Button>
          </div>
        )
      }
      title="Save your recovery code"
    >
      <div className="rr-g-stack">
        <p>Save this code now. You won’t see it again.</p>
        <div className="rr-g-copy">
          <span className="sr-only">Recovery code: </span>
          <code className="rr-g-copy__value">{code}</code>
        </div>
        <div className="rr-g-buttons">
          <Button className="max-sm:w-full" onClick={() => void copyText(code).then(setCopied)} tone="outlined">
            {copied === "copied" ? "Copied" : "Copy"}
          </Button>
          <a
            className={buttonClass({ tone: "outlined", className: "max-sm:w-full" })}
            download="dataconnect-recovery-code.txt"
            href={`data:text/plain;charset=utf-8,${encodeURIComponent(`${code}\n`)}`}
          >
            Download as a file
          </a>
        </div>
        {failure ? <p role="status">{failure}</p> : null}
        <label className="rr-g-check">
          <input checked={saved} onChange={(event) => setSaved(event.currentTarget.checked)} type="checkbox" /> {SAVED_LABEL}
        </label>
        {offerHelp ? (
          <>
            <label className="rr-g-check">
              <input
                aria-describedby="invite-sign-in-help-detail"
                checked={help}
                onChange={(event) => setHelp(event.currentTarget.checked)}
                type="checkbox"
              />{" "}
              {joinHelpLabel(helper ?? "")}
            </label>
            {/* This page shows the person's new recovery code, so it exists. */}
            <p className="rr-g-second" id="invite-sign-in-help-detail">
              {helpOnSentences({ hasRecoveryCode: true })}
            </p>
          </>
        ) : null}
        {problem ? <p role="alert">{problem}</p> : null}
      </div>
    </TaskPage>
  );
}
