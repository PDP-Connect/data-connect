"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { UNNAMED_ACCOUNT_LABEL } from "@pdpp/display";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { clearLegacySavedViewsAfterSignOut, SAVED_VIEW_SCOPE_PARAM, savedViewPreferencesScope } from "../explore/explore-saved-views.ts";
import { OwnerAccountContext, type OwnerAccount, type SignedInOwnerAccount } from "./owner-account-context.ts";
import { OWNER_ACCOUNT_RECHECK_EVENT, requestOwnerAccountRecheck } from "./owner-account-recheck.ts";
import styles from "./shell-account.module.css";
import { BoundedLoading } from "./bounded-loading.tsx";
import { Button, buttonClass } from "./button.tsx";
import { FailureNotice } from "./failure-notice.tsx";
import { PersonMark } from "./person-mark.tsx";

const SIGN_OUT_SIGNAL = "pdpp.owner.signOut";
type AccountScope = { kind: "open" | "signed"; preferencesScope: string };
type AccountStatus = { checking: boolean; unavailable: boolean; signedOut: boolean; rememberedView: boolean };
const OwnerAccountScopeContext = createContext<AccountScope | null>(null);
/**
 * An account the caller has already confirmed, for a render that never runs effects (a test of what a
 * page draws). Nothing in the app provides it, so a real session still starts unconfirmed and is read
 * from the server. The gate still compares this account with the expected scope: a mismatch stays closed.
 */
export const ConfirmedOwnerAccountContext = createContext<OwnerAccount | null>(null);
const OwnerAccountStatusContext = createContext<AccountStatus>({ checking: true, unavailable: false, signedOut: false, rememberedView: false });

/**
 * The account answer the server read for this request, as the endpoint sent it. The provider parses it
 * with the same reader it uses for its own check, and starts from it when it matches the page's scope.
 */
const ServerAccountAnswerContext = createContext<unknown>(null);

export function OwnerAccountScopeBoundary({ answer = null, children, scope }: { answer?: unknown; children: ReactNode; scope: AccountScope | null }) {
  return <OwnerAccountScopeContext.Provider value={scope}>
    <ServerAccountAnswerContext.Provider value={answer}>{children}</ServerAccountAnswerContext.Provider>
  </OwnerAccountScopeContext.Provider>;
}

function serverConfirmedAccount(answer: unknown, scope: AccountScope | null): OwnerAccount | null {
  const account = answer === null ? null : parseOwnerAccount(answer);
  if (!account || !scope) return null;
  const kind = account.csrfToken === null ? "open" : "signed";
  return account.preferencesScope === scope.preferencesScope && kind === scope.kind ? account : null;
}

/**
 * The shell's content area scrolls, not the window, so the browser does not keep its place. When the gate
 * stands in for the page the area is short and falls back to its top. Once the same page is shown again,
 * put the reader back where they were.
 */
function useKeptReadingPlace(shown: boolean) {
  const place = useRef<{ page: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const content = document.querySelector<HTMLElement>(".rr-content");
    if (!shown || !content) return;
    if (place.current?.page === window.location.pathname) content.scrollTop = place.current.top;
    const remember = () => {
      place.current = { page: window.location.pathname, top: content.scrollTop };
    };
    content.addEventListener("scroll", remember, { passive: true });
    return () => content.removeEventListener("scroll", remember);
  }, [shown]);
}

export function OwnerAccountGate({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  const status = useContext(OwnerAccountStatusContext);
  const account = useContext(OwnerAccountContext);
  const expectedScope = useContext(OwnerAccountScopeContext);
  const kind = account?.csrfToken === null ? "open" : account ? "signed" : null;
  const scopeConfirmed = Boolean(account && expectedScope && account.preferencesScope === expectedScope.preferencesScope && kind === expectedScope.kind);
  useKeptReadingPlace(scopeConfirmed && !status.signedOut && !status.rememberedView && !status.unavailable && !status.checking);
  if (status.signedOut) return <section><a className={buttonClass({ tone: "filled" })} href="/owner/login">Sign in</a></section>;
  if (status.rememberedView) return <section><a href="/explore">Explore</a></section>;
  if (status.unavailable) {
    return <section aria-live="polite" role="status"><FailureNotice retry={<Button onClick={onRetry} tone="outlined">Try again</Button>}>Your session could not be verified.</FailureNotice></section>;
  }
  if (status.checking || !scopeConfirmed) {
    return <BoundedLoading><p role="status">Checking your session…</p></BoundedLoading>;
  }
  return children;
}

function rememberedExploreScope(): string | null {
  if (window.location.pathname !== "/explore") return null;
  return new URLSearchParams(window.location.search).get(SAVED_VIEW_SCOPE_PARAM);
}

function sameAccount(a: OwnerAccount, b: OwnerAccount): boolean {
  return a.name === b.name && a.csrfToken === b.csrfToken && a.preferencesScope === b.preferencesScope
    && (a.csrfToken === null ? null : a.personId ?? null) === (b.csrfToken === null ? null : b.personId ?? null)
    && (a.csrfToken === null ? false : a.hasPicture ?? false) === (b.csrfToken === null ? false : b.hasPicture ?? false)
    && (a.csrfToken === null ? null : a.sessionRef ?? null) === (b.csrfToken === null ? null : b.sessionRef ?? null);
}

function parseOwnerAccount(value: unknown): OwnerAccount | null {
  if (typeof value !== "object" || value === null) return null;
  const account = value as Record<string, unknown>;
  if (account.object !== "owner_account") return null;
  const preferencesScope = typeof account.preferencesScope === "string" && /^[A-Za-z0-9_-]+$/u.test(account.preferencesScope)
    ? account.preferencesScope
    : null;
  // A person who has not chosen a name has none (null); an empty name is not an answer.
  const name = account.name === null ? null : typeof account.name === "string" && account.name.trim() ? account.name : undefined;
  if (name !== undefined && account.csrfToken === null && preferencesScope) {
    return { name, csrfToken: null, preferencesScope };
  }
  if (
    name === undefined ||
    typeof account.csrfToken !== "string" ||
    account.csrfToken.length === 0
  ) return null;
  // A signed account without a valid scope cannot be matched to the page. Reloading would meet the same answer, so
  // it is not a session change: the payload is not an account this page can use.
  if (!preferencesScope) return null;
  const sessionRef = typeof account.sessionRef === "string" && /^[A-Za-z0-9_-]+$/u.test(account.sessionRef) ? account.sessionRef : null;
  const rawPersonId = account.personId ?? account.id;
  const personId = typeof rawPersonId === "string" && rawPersonId ? rawPersonId : null;
  const hasPicture = account.hasPicture === true;
  return { name, csrfToken: account.csrfToken, preferencesScope, sessionRef, personId, hasPicture };
}

export function OwnerAccountProvider({ children, onSessionChange }: { children: ReactNode; onSessionChange?: () => void }) {
  // Every refresh of the page hands the scope down as a new object. Only a scope that says something else
  // starts the check below again: a restart can take the page away while it asks.
  const scope = useContext(OwnerAccountScopeContext);
  const scopeKind = scope?.kind;
  const scopeName = scope?.preferencesScope;
  const expectedScope = useMemo<AccountScope | null>(
    () => scopeKind && scopeName ? { kind: scopeKind, preferencesScope: scopeName } : null,
    [scopeKind, scopeName],
  );
  const confirmed = useContext(ConfirmedOwnerAccountContext);
  const serverAnswer = useContext(ServerAccountAnswerContext);
  // The server's own read of this request's session. The page is drawn from it, and the first check
  // below only confirms it, so a signed-in owner never sees the gate stand in for the page.
  const [serverAccount] = useState(() => serverConfirmedAccount(serverAnswer, expectedScope));
  const [account, setAccount] = useState<OwnerAccount | null>(confirmed ?? serverAccount);
  const [signedOutElsewhere, setSignedOutElsewhere] = useState(false);
  const [rememberedViewSuspended, setRememberedViewSuspended] = useState(false);
  const [checking, setChecking] = useState(confirmed === null && serverAccount === null);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let controller: AbortController | null = null;
    let checking = false;
    let lastAccount: OwnerAccount | null = confirmed ?? serverAccount;
    let accountVisible = lastAccount !== null;
    let suspended = document.visibilityState === "hidden";
    let confirmedSignOut = false;
    // A tab that was hidden (not unloaded or frozen) keeps its page. It is rechecked in the background on return.
    let recheckOnReturn = false;
    // A page asked for a fresh read (it changed what the account shows) while a read that left earlier was
    // still out. That read may carry the old answer, so one more read follows it.
    let recheckAfterCurrent = false;
    let sessionChangeDetected = false;

    function handleSessionChange() {
      if (sessionChangeDetected) return;
      sessionChangeDetected = true;
      accountVisible = false;
      setAccount(null);
      setUnavailable(true);
      onSessionChange?.();
      if (onSessionChange) return;
      if (window.location.pathname === "/explore" && window.location.search) {
        window.location.replace("/explore");
      } else {
        window.location.reload();
      }
    }

    function clearAccount() {
      controller?.abort();
      controller = null;
      checking = false;
      accountVisible = false;
      setAccount(null);
      setChecking(true);
    }

    function suspend() {
      suspended = true;
      recheckOnReturn = false;
      // Clear the visible account before the browser can freeze this page.
      flushSync(() => {
        clearAccount();
        if (rememberedExploreScope() !== null) setRememberedViewSuspended(true);
      });
    }

    /**
     * Ask the server who is signed in. A foreground check clears the account first, so the gate stands in for the page
     * until the answer arrives. Background checks include confirmation of the first server-rendered account.
     * They leave a confirmed page and everything typed on it alone unless the account changes or cannot be verified.
     */
    function refreshAccount(background = false) {
      if (sessionChangeDetected) return;
      if (background && (checking || !accountVisible)) return;
      if (!background) clearAccount();
      // A read that leaves now answers every request made before it.
      recheckAfterCurrent = false;
      const nextController = new AbortController();
      controller = nextController;
      // Time out the visible check even if a transport ignores abort and never settles.
      // Keep the controller after a normal completion so pagehide/freeze can still invalidate it.
      const deadline = setTimeout(() => {
        if (controller !== nextController || nextController.signal.aborted) return;
        controller = null;
        nextController.abort();
        checking = false;
        accountVisible = false;
        setRememberedViewSuspended(false);
        setAccount(null);
        setUnavailable(true);
        setChecking(false);
        // A recheck asked for while this read was out (a name was saved meanwhile) still gets its own read.
        if (recheckAfterCurrent && document.visibilityState !== "hidden") refreshAccount();
      }, SESSION_CHECK_DEADLINE_MS);
      const stopDeadline = () => clearTimeout(deadline);
      nextController.signal.addEventListener("abort", stopDeadline, { once: true });
      checking = true;
      if (!background) {
        setChecking(true);
        setUnavailable(false);
      }
      void fetch("/owner/sessions?view=account", {
        cache: "no-store",
        credentials: "same-origin",
        signal: nextController.signal,
      })
        .then(async response => {
          if (nextController.signal.aborted) return;
          if (response.status === 401 || response.status === 403 || (response.status === 404 && lastAccount?.csrfToken === null)) {
            if (confirmedSignOut) suspended = true;
            else if (lastAccount !== null) handleSessionChange();
            else setUnavailable(true);
            return;
          }
          const value = response.ok ? parseOwnerAccount(await response.json()) : null;
          if (nextController.signal.aborted) return;
          const accountKind = value?.csrfToken === null ? "open" : value ? "signed" : null;
          if (value && (!expectedScope || value.preferencesScope !== expectedScope.preferencesScope || accountKind !== expectedScope.kind)) {
            if (expectedScope) handleSessionChange();
            else setUnavailable(true);
            return;
          }
          if (value && (confirmedSignOut || (lastAccount && (
            value.csrfToken !== lastAccount.csrfToken || value.preferencesScope !== lastAccount.preferencesScope ||
            (value.csrfToken !== null && lastAccount.csrfToken !== null &&
              Boolean(value.sessionRef && lastAccount.sessionRef && value.sessionRef !== lastAccount.sessionRef))
          )))) {
            handleSessionChange();
            return;
          }
          if (confirmedSignOut) {
            suspended = true;
            return;
          }
          const remembered = rememberedExploreScope();
          if (remembered !== null) {
            if (!value?.preferencesScope) {
              // No usable answer for a remembered page: say so, with the retry, as any other unusable answer does.
              accountVisible = false;
              setRememberedViewSuspended(false);
              setAccount(null);
              setUnavailable(true);
              return;
            }
            if (savedViewPreferencesScope(value.preferencesScope, value.csrfToken === null) !== remembered) {
              handleSessionChange();
              return;
            }
            setRememberedViewSuspended(false);
          }
          // The same session shown with a different name (or sign-in reference) still has to replace what is on screen.
          const unchanged = background && value && lastAccount !== null && sameAccount(lastAccount, value);
          if (value) lastAccount = value;
          accountVisible = value !== null;
          if (!unchanged) setAccount(value);
          setUnavailable(!value);
        })
        .catch(() => {
          if (!nextController.signal.aborted) {
            accountVisible = false;
            setRememberedViewSuspended(false);
            setAccount(null);
            setUnavailable(true);
          }
        })
        .finally(() => {
          stopDeadline();
          nextController.signal.removeEventListener("abort", stopDeadline);
          if (controller === nextController) {
            checking = false;
            setChecking(false);
            if (recheckOnReturn && document.visibilityState !== "hidden") resumeIfVisible();
            else if (recheckAfterCurrent && document.visibilityState !== "hidden") refreshAccount(accountVisible);
          }
        });
    }

    function resumeIfVisible() {
      if (document.visibilityState === "hidden") return;
      if (suspended) {
        suspended = false;
        recheckOnReturn = false;
        refreshAccount();
      } else if (recheckOnReturn && !checking) {
        recheckOnReturn = false;
        refreshAccount(accountVisible);
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState !== "hidden") {
        resumeIfVisible();
      } else if (!suspended && accountVisible) {
        // The page is still alive and its account is confirmed: keep it, and recheck when the tab is shown again.
        recheckOnReturn = true;
      } else {
        suspend();
      }
    }

    function onPageShow(event: PageTransitionEvent) {
      if (event.persisted) resumeIfVisible();
    }

    function onPageHide() {
      suspend();
    }

    function onFocus() {
      if (document.visibilityState === "hidden" || checking) return;
      if (suspended) resumeIfVisible();
      else {
        recheckOnReturn = false;
        // A first check that failed has no confirmed account to keep on screen: check again as a normal first check.
        refreshAccount(accountVisible);
      }
    }

    function onRecheckRequested() {
      if (document.visibilityState === "hidden") {
        // A kept page is read again when it is shown; a suspended one starts from a fresh read anyway.
        if (!suspended && accountVisible) recheckOnReturn = true;
        return;
      }
      if (checking) {
        recheckAfterCurrent = true;
        return;
      }
      refreshAccount(accountVisible);
    }

    function onStorage(event: StorageEvent) {
      if (event.key !== SIGN_OUT_SIGNAL || event.newValue === null) return;
      confirmedSignOut = true;
      suspended = true;
      setUnavailable(true);
      flushSync(() => {
        clearAccount();
        setSignedOutElsewhere(true);
      });
      if (window.location.pathname === "/explore" && window.location.search) {
        window.history.replaceState(window.history.state, "", "/explore");
      }
      resumeIfVisible();
    }

    if (!suspended) refreshAccount(accountVisible);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener(OWNER_ACCOUNT_RECHECK_EVENT, onRecheckRequested);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("freeze", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("storage", onStorage);
    return () => {
      controller?.abort();
      controller = null;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(OWNER_ACCOUNT_RECHECK_EVENT, onRecheckRequested);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("freeze", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("storage", onStorage);
    };
  }, [confirmed, expectedScope, onSessionChange, serverAccount]);

  return <OwnerAccountContext.Provider value={account}>
    <OwnerAccountStatusContext.Provider value={{ checking, unavailable, signedOut: signedOutElsewhere, rememberedView: rememberedViewSuspended }}>
      {children}
    </OwnerAccountStatusContext.Provider>
  </OwnerAccountContext.Provider>;
}

export function ShellAccountFooter() {
  const account = useContext(OwnerAccountContext);
  if (!account) return null;

  return <AccountDetails account={account} />;
}

export function ShellAccountHeader() {
  const account = useContext(OwnerAccountContext);
  if (!account) return null;

  return <AccountDetails account={account} header />;
}

export function ShellAccountDrawerAction() {
  const account = useContext(OwnerAccountContext);
  if (!account?.csrfToken) return null;

  return <LogoutForm account={account} />;
}

/**
 * The person's name as the account control shows it: the whole name when it fits in the room it has,
 * the first name when it does not. A name is never cut mid-word and never ends in dots. When only the
 * first name shows, the whole name is still the control's accessible name. `key` the part by name: a
 * new name starts whole.
 */
function FittedName({ name, className }: { name: string; className: string | undefined }) {
  const element = useRef<HTMLSpanElement>(null);
  const [firstOnly, setFirstOnly] = useState(false);
  // Counts the times the room may have changed. A change while the whole name shows leaves `firstOnly`
  // as it was, so the count is what makes the measuring below run again.
  const [measured, setMeasured] = useState(0);
  // Before paint, while the whole name is on show: does it overflow the box it is in?
  // biome-ignore lint/correctness/useExhaustiveDependencies: `measured` only says "measure again"; the effect reads the box, not the count.
  useLayoutEffect(() => {
    const box = element.current;
    if (box && !firstOnly && box.scrollWidth > box.clientWidth) setFirstOnly(true);
  }, [firstOnly, measured]);
  // A wider (or narrower) window may give the whole name room (or take it away), and so may a font that
  // arrives after first paint: start from the whole name and measure again.
  useEffect(() => {
    const remeasure = () => {
      setFirstOnly(false);
      setMeasured(count => count + 1);
    };
    window.addEventListener("resize", remeasure);
    void document.fonts?.ready.then(remeasure);
    return () => window.removeEventListener("resize", remeasure);
  }, []);
  const first = /^\S+/u.exec(name.trim())?.[0] ?? name;
  return <span aria-label={firstOnly ? name : undefined} className={className} data-account-name="" ref={element}>{firstOnly ? first : name}</span>;
}


function AccountDetails({ account, header = false }: { account: OwnerAccount; header?: boolean }) {
  const name = account.name ?? UNNAMED_ACCOUNT_LABEL;
  if (account.csrfToken === null) {
    return <div className={`${styles.account}${header ? ` ${styles.headerName}` : ""}`}><FittedName className={styles.name} key={name} name={name} /></div>;
  }
  // The scene checks allow this fold, and only this one, outside Technical details (e2e/scenes/checks.ts).
  // A person can open it before React runs here, and `AccountMenuScript` can: React must not object to `open`.
  return <details className={header ? `${styles.account} ${styles.headerAccount}` : styles.account} data-account-menu="" suppressHydrationWarning>
    <summary className={header ? `${styles.summary} ${styles.headerSummary}` : styles.summary}>
      <PersonMark
        hasPicture={account.hasPicture}
        initialsClassName={styles.avatar}
        name={name}
        personId={account.personId}
        pictureClassName={styles.avatarPicture}
      />
      <FittedName className={styles.name} key={name} name={name} />
    </summary>
    <div className={styles.menu}><LogoutForm account={account} /></div>
  </details>;
}

const SIGN_OUT_DEADLINE_MS = 10_000;
const SESSION_CHECK_DEADLINE_MS = 5_000;

async function withinDeadline<T>(ms: number, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await action(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

async function readSessionAccount(): Promise<"ended" | "unknown" | SignedInOwnerAccount> {
  try {
    return await withinDeadline(SESSION_CHECK_DEADLINE_MS, async signal => {
      const response = await fetch("/owner/sessions?view=account", {
        cache: "no-store", credentials: "same-origin", signal,
      });
      // 403 is a refusal, not confirmation that the session ended.
      if (response.status === 401) return "ended";
      if (!response.ok) return "unknown";
      const current = parseOwnerAccount(await response.json());
      return current && current.csrfToken !== null ? current : "unknown";
    });
  } catch {
    return "unknown";
  }
}

async function postSignOut(action: string, csrfToken: string, sessionRef: string): Promise<number | null> {
  try {
    return await withinDeadline(SIGN_OUT_DEADLINE_MS, async signal => {
      const response = await fetch(action, {
        method: "POST",
        body: new URLSearchParams({ _csrf: csrfToken, session_ref: sessionRef }),
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        redirect: "error",
        signal,
      });
      return response.status;
    });
  } catch {
    return null;
  }
}

function finishSignOut(confirmedPost: boolean) {
  try {
    const storage = window.localStorage;
    if (confirmedPost) clearLegacySavedViewsAfterSignOut(204, storage);
    storage.setItem(SIGN_OUT_SIGNAL, crypto.randomUUID());
  } catch {
    // Storage can be unavailable. The session has already ended.
  }
  window.location.replace("/owner/login");
}

function LogoutForm({ account }: { account: SignedInOwnerAccount }) {
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<"refreshed" | "failed" | null>(null);
  async function signOut(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedback(null);
    const { action } = event.currentTarget;
    const sessionRef = account.sessionRef;
    const stop = (message: "refreshed" | "failed" = "failed") => {
      setFeedback(message);
      setSubmitting(false);
    };
    if (!sessionRef) {
      const current = await readSessionAccount();
      if (current === "ended") {
        finishSignOut(false);
      } else if (current === "unknown" || !current.sessionRef) {
        stop();
      } else if (current.preferencesScope !== account.preferencesScope) {
        window.location.reload();
      } else {
        // Sign out only on a new click made against the newly confirmed view.
        requestOwnerAccountRecheck();
        stop("refreshed");
      }
      return;
    }
    const outcome = await postSignOut(action, account.csrfToken, sessionRef);
    if (outcome === 204) { finishSignOut(true); return; }
    if (outcome === 409) { window.location.reload(); return; }

    const current = await readSessionAccount();
    if (current === "ended") { finishSignOut(false); return; }
    if (current === "unknown" || !current.sessionRef) { stop(); return; }
    if (current.sessionRef !== sessionRef || current.preferencesScope !== account.preferencesScope) {
      window.location.reload();
      return;
    }
    // A CSRF token does not identify a session. The confirmed public reference does.
    const retry = await postSignOut(action, current.csrfToken, sessionRef);
    if (retry === 204) { finishSignOut(true); return; }
    if (retry === 409) { window.location.reload(); return; }
    stop();
  }

  return <form action="/owner/logout" method="post" onSubmit={signOut}>
    <input name="_csrf" type="hidden" value={account.csrfToken} />
    <input name="session_ref" type="hidden" value={account.sessionRef ?? ""} />
    <button className={styles.signOut} disabled={submitting} type="submit">Sign out</button>
    {feedback === "refreshed" ? <p role="status">Your session was refreshed. Choose Sign out again.</p> : null}
    {feedback === "failed" ? <p role="alert">Couldn’t sign out. Check your connection and try again.</p> : null}
  </form>;
}
