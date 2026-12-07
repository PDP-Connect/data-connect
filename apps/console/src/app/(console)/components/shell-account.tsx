"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { SAVED_VIEW_SCOPE_PARAM, savedViewPreferencesScope } from "../explore/explore-saved-views.ts";
import { OwnerAccountContext, type OwnerAccount, type SignedInOwnerAccount } from "./owner-account-context.ts";
import styles from "./shell-account.module.css";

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

export function OwnerAccountGate({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  const status = useContext(OwnerAccountStatusContext);
  const account = useContext(OwnerAccountContext);
  const expectedScope = useContext(OwnerAccountScopeContext);
  const kind = account?.csrfToken === null ? "open" : account ? "signed" : null;
  const scopeConfirmed = Boolean(account && expectedScope && account.preferencesScope === expectedScope.preferencesScope && kind === expectedScope.kind);
  if (status.signedOut) return <section><a href="/owner/login">Sign in</a></section>;
  if (status.rememberedView) return <section><a href="/explore">Explore</a></section>;
  if (status.unavailable) {
    return <section aria-live="polite" role="status"><p>Your session could not be verified.</p><button onClick={onRetry} type="button">Try again</button></section>;
  }
  if (status.checking || !scopeConfirmed) {
    return <section aria-busy="true" aria-live="polite" role="status"><p>Checking your session…</p><button onClick={onRetry} type="button">Try again</button></section>;
  }
  return children;
}

function rememberedExploreScope(): string | null {
  if (window.location.pathname !== "/explore") return null;
  return new URLSearchParams(window.location.search).get(SAVED_VIEW_SCOPE_PARAM);
}

function sameAccount(a: OwnerAccount, b: OwnerAccount): boolean {
  return a.name === b.name && a.csrfToken === b.csrfToken && a.preferencesScope === b.preferencesScope
    && ("sessionRef" in a ? a.sessionRef : null) === ("sessionRef" in b ? b.sessionRef : null);
}

function parseOwnerAccount(value: unknown): OwnerAccount | null {
  if (typeof value !== "object" || value === null) return null;
  const account = value as Record<string, unknown>;
  if (account.object !== "owner_account") return null;
  const preferencesScope = typeof account.preferencesScope === "string" && /^[A-Za-z0-9_-]+$/u.test(account.preferencesScope)
    ? account.preferencesScope
    : null;
  if (account.name === null && account.csrfToken === null && preferencesScope) {
    return { name: null, csrfToken: null, preferencesScope };
  }
  if (
    typeof account.name !== "string" ||
    account.name.trim().length === 0 ||
    typeof account.csrfToken !== "string" ||
    account.csrfToken.length === 0
  ) return null;
  // A signed account without a valid scope cannot be matched to the page. Reloading would meet the same answer, so
  // it is not a session change: the payload is not an account this page can use.
  if (!preferencesScope) return null;
  const sessionRef = typeof account.sessionRef === "string" && /^[A-Za-z0-9_-]+$/u.test(account.sessionRef) ? account.sessionRef : null;
  return { name: account.name, csrfToken: account.csrfToken, preferencesScope, sessionRef };
}

export function OwnerAccountProvider({ children, onSessionChange }: { children: ReactNode; onSessionChange?: () => void }) {
  const expectedScope = useContext(OwnerAccountScopeContext);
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
    let lastAccount: OwnerAccount | null = serverAccount;
    let suspended = document.visibilityState === "hidden";
    let confirmedSignOut = false;
    // A tab that was hidden (not unloaded or frozen) keeps its page. It is rechecked in the background on return.
    let recheckOnReturn = false;
    let sessionChangeDetected = false;

    function handleSessionChange() {
      if (sessionChangeDetected) return;
      sessionChangeDetected = true;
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
      setAccount(null);
      setChecking(true);
    }

    function suspend() {
      if (suspended) return;
      suspended = true;
      // Clear the visible account before the browser can freeze this page.
      flushSync(() => {
        clearAccount();
        if (rememberedExploreScope() !== null) setRememberedViewSuspended(true);
      });
    }

    /**
<<<<<<< HEAD
     * Ask the server who is signed in. A foreground check clears the account first, so the gate stands in for the page
     * until the answer arrives. A background check leaves the page and everything typed on it alone: it replaces the
     * page only when the answer is a different session or no answer at all.
     */
    function refreshAccount(background = false) {
      if (sessionChangeDetected) return;
      if (background && (checking || lastAccount === null)) return;
      if (!background) clearAccount();
      const nextController = new AbortController();
      controller = nextController;
      checking = true;
      if (!background) {
=======
     * Ask the server who is signed in. A foreground check clears the account first, so the gate stands in
     * for the page until the answer arrives. A confirming check (the first one, after the server drew the
     * page from its own read) leaves the page alone: it replaces it only on a different or missing answer.
     */
    function refreshAccount(confirming = false) {
      if (sessionChangeDetected) return;
      if (!confirming) clearAccount();
      const nextController = new AbortController();
      controller = nextController;
      checking = true;
      if (!confirming) {
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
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
            value.csrfToken !== lastAccount.csrfToken || value.preferencesScope !== lastAccount.preferencesScope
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
          if (!unchanged) setAccount(value);
          setUnavailable(!value);
        })
        .catch(() => {
          if (!nextController.signal.aborted) {
            setAccount(null);
            setUnavailable(true);
          }
        })
        .finally(() => {
          if (controller === nextController) {
            checking = false;
            setChecking(false);
          }
        });
    }

    function resumeIfVisible() {
      if (document.visibilityState === "hidden") return;
      if (suspended) {
        suspended = false;
        recheckOnReturn = false;
        refreshAccount();
      } else if (recheckOnReturn) {
        recheckOnReturn = false;
        refreshAccount(true);
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState !== "hidden") {
        resumeIfVisible();
      } else if (!suspended && lastAccount !== null && !checking) {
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
        refreshAccount(lastAccount !== null);
      }
    }

    function onRecheckRequested() {
      if (document.visibilityState === "hidden" || checking) return;
      refreshAccount(lastAccount !== null);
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

    if (!suspended) refreshAccount(serverAccount !== null);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener(OWNER_ACCOUNT_RECHECK_EVENT, onRecheckRequested);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("freeze", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("storage", onStorage);
    return () => {
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener(OWNER_ACCOUNT_RECHECK_EVENT, onRecheckRequested);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("freeze", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("storage", onStorage);
    };
  }, [expectedScope, onSessionChange, serverAccount]);

  return <OwnerAccountContext.Provider value={account}>
    <OwnerAccountStatusContext.Provider value={{ checking, unavailable, signedOut: signedOutElsewhere, rememberedView: rememberedViewSuspended }}>
      {children}
    </OwnerAccountStatusContext.Provider>
  </OwnerAccountContext.Provider>;
}

export function ShellAccountFooter() {
  const account = useContext(OwnerAccountContext);
  if (!account?.csrfToken) return null;

  return <AccountDetails account={account} />;
}

export function ShellAccountHeader() {
  const account = useContext(OwnerAccountContext);
  if (!account?.csrfToken) return null;

  return <AccountDetails account={account} header />;
}

export function ShellAccountDrawerAction() {
  const account = useContext(OwnerAccountContext);
  if (!account?.csrfToken) return null;

  return <LogoutForm account={account} />;
}

function AccountDetails({ account, header = false }: { account: SignedInOwnerAccount; header?: boolean }) {
  return <details className={header ? `${styles.account} ${styles.headerAccount}` : styles.account}>
    <summary className={header ? `${styles.summary} ${styles.headerSummary}` : styles.summary}>
      <span className={styles.name}>{account.name}</span>
    </summary>
    <div className={styles.menu}><LogoutForm account={account} /></div>
  </details>;
}

/** How long a sign-out, or a look at the session after one, may take before it counts as having no answer. */
const SIGN_OUT_DEADLINE_MS = 10_000;
const SESSION_CHECK_DEADLINE_MS = 5_000;

/** Run a request that is cut off, and reported as having no answer, once its deadline passes. */
async function withDeadline<T>(deadlineMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadlineMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** Tell the account provider to read the session again. The sign-out menu does not own that read. */
export const OWNER_ACCOUNT_RECHECK_EVENT = "pdpp:owner-account-recheck";

/**
 * What the server says about the browser's session now: gone (401, the only answer that means signed out), a
 * signed-in account, or no usable answer. A 403 is not "gone": the server also answers it for a person who is paused or
 * removed while the session is still valid, so it is "unknown".
 */
async function readSessionAccount(): Promise<"ended" | "unknown" | SignedInOwnerAccount> {
  try {
    return await withDeadline(SESSION_CHECK_DEADLINE_MS, async signal => {
      const response = await fetch("/owner/sessions?view=account", {
        cache: "no-store",
        credentials: "same-origin",
        signal,
      });
      if (response.status === 401) return "ended";
      if (!response.ok) return "unknown";
      const current = parseOwnerAccount(await response.json());
      return current === null || current.csrfToken === null ? "unknown" : current;
    });
  } catch {
    return "unknown";
  }
}

/**
 * What the session is after a sign-out that did not clearly succeed: gone, still the one the page was drawn for,
 * replaced by another, or not known. "Same" is claimed only when the server names both sessions and the names are
 * equal. The CSRF token is never identity: it is not specific to a session, so equal tokens prove nothing. When either
 * side has no session name, the answer is "unnamed": not known, and the account itself should be read again.
 */
async function sessionAfterAmbiguousSignOut(account: SignedInOwnerAccount): Promise<"ended" | "same" | "replaced" | "unnamed" | "unknown"> {
  const current = await readSessionAccount();
  if (typeof current === "string") return current;
  if (account.sessionRef === null || current.sessionRef === null) return "unnamed";
  return current.sessionRef === account.sessionRef ? "same" : "replaced";
}

/**
 * One sign-out post within its deadline: the status the server answered, or null when there was no answer. It always
 * names the session to end. A post with no name would end whatever session the cookie carries by then, so the page
 * never sends one.
 */
async function postSignOut(action: string, csrfToken: string, sessionRef: string): Promise<number | null> {
  try {
    return await withDeadline(SIGN_OUT_DEADLINE_MS, async signal => {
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

function finishSignOut() {
  try {
    window.localStorage.setItem(SIGN_OUT_SIGNAL, crypto.randomUUID());
  } catch {
    // Storage can be unavailable. Sign-out has already completed.
  }
  window.location.replace("/owner/login");
}

function LogoutForm({ account }: { account: SignedInOwnerAccount }) {
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refreshed, setRefreshed] = useState(false);
  async function signOut(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFailed(false);
    setRefreshed(false);
    const action = event.currentTarget.action;
    const stopWithFailure = () => {
      setFailed(true);
      setSubmitting(false);
    };
    // An account view with no session name cannot say which session the click is for: the same name and scope is
    // what a fresh sign-in of the same person shows too. So that click signs nothing out. Read the account, replace
    // the view with what the server names, and ask for the click again; only a click made against a named view posts.
    if (account.sessionRef === null) {
      const fresh = await readSessionAccount();
      if (fresh === "ended") {
        finishSignOut();
        return;
      }
      if (fresh === "unknown") {
        stopWithFailure();
        return;
      }
      if (fresh.name !== account.name || fresh.preferencesScope !== account.preferencesScope) {
        window.location.reload();
        return;
      }
      window.dispatchEvent(new window.Event(OWNER_ACCOUNT_RECHECK_EVENT));
      if (fresh.sessionRef === null) {
        stopWithFailure();
      } else {
        setRefreshed(true);
        setSubmitting(false);
      }
      return;
    }
    const named: SignedInOwnerAccount = account;
    const sessionRef = named.sessionRef as string;
    const status = await postSignOut(action, named.csrfToken, sessionRef);
    if (status === 204) {
      finishSignOut();
      return;
    }
    if (status === 409) {
      // The server holds a different session than the one this page was drawn for. Nothing was ended; the page is
      // stale, so load it again rather than act for an account that is no longer the browser's.
      window.location.reload();
      return;
    }
    // Any other answer (a dropped connection, no answer in time, a refusal) leaves the sign-out unknown. Look at the
    // session first, within a deadline. Send the sign-out again only when the server confirms this is still the
    // session the page was drawn for, and send it as a request that names that session, so a session that replaced it
    // in the meantime is not signed out. That one resend has the same deadline and the same failure message.
    const session = await sessionAfterAmbiguousSignOut(named);
    if (session === "ended") {
      finishSignOut();
      return;
    }
    if (session === "replaced") {
      window.location.reload();
      return;
    }
    if (session === "same") {
      const again = await postSignOut(action, named.csrfToken, sessionRef);
      if (again === 204) {
        finishSignOut();
        return;
      }
      if (again === 409) {
        window.location.reload();
        return;
      }
    } else if (session === "unnamed") {
      // Without the server's name for this session on both sides there is nothing to compare, so nothing is sent
      // again. Read the account again so the page does not go on showing an account it cannot confirm.
      window.dispatchEvent(new window.Event(OWNER_ACCOUNT_RECHECK_EVENT));
    }
    setFailed(true);
    setSubmitting(false);
  }

  return <form action="/owner/logout" method="post" onSubmit={signOut}>
    <input name="_csrf" type="hidden" value={account.csrfToken} />
    {account.sessionRef ? <input name="session_ref" type="hidden" value={account.sessionRef} /> : null}
    <button className={styles.signOut} disabled={submitting} type="submit">Sign out</button>
    {refreshed ? <p role="status">Your session was refreshed. Choose Sign out again.</p> : null}
    {failed ? <p role="alert">Couldn&apos;t sign out. Check your connection and try again.</p> : null}
  </form>;
}
