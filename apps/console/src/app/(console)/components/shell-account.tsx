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
const OwnerAccountStatusContext = createContext<AccountStatus>({ checking: true, unavailable: false, signedOut: false, rememberedView: false });

export function OwnerAccountScopeBoundary({ children, scope }: { children: ReactNode; scope: AccountScope | null }) {
  return <OwnerAccountScopeContext.Provider value={scope}>{children}</OwnerAccountScopeContext.Provider>;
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
  return { name: account.name, csrfToken: account.csrfToken, preferencesScope };
}

export function OwnerAccountProvider({ children, onSessionChange }: { children: ReactNode; onSessionChange?: () => void }) {
  const expectedScope = useContext(OwnerAccountScopeContext);
  const [account, setAccount] = useState<OwnerAccount | null>(null);
  const [signedOutElsewhere, setSignedOutElsewhere] = useState(false);
  const [rememberedViewSuspended, setRememberedViewSuspended] = useState(false);
  const [checking, setChecking] = useState(true);
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    let controller: AbortController | null = null;
    let checking = false;
    let lastAccount: OwnerAccount | null = null;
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
            if (!value?.preferencesScope) return;
            if (savedViewPreferencesScope(value.preferencesScope, value.csrfToken === null) !== remembered) {
              handleSessionChange();
              return;
            }
            setRememberedViewSuspended(false);
          }
          const unchanged = background && value && lastAccount?.csrfToken === value.csrfToken && lastAccount.preferencesScope === value.preferencesScope;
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
        refreshAccount(true);
      }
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

    if (!suspended) refreshAccount();
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pagehide", onPageHide);
    document.addEventListener("freeze", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("storage", onStorage);
    return () => {
      controller?.abort();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pagehide", onPageHide);
      document.removeEventListener("freeze", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("storage", onStorage);
    };
  }, [expectedScope, onSessionChange]);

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

/** What the session is after a sign-out whose answer never came back: gone, still the same one, or not known. */
async function sessionAfterLostAnswer(account: SignedInOwnerAccount): Promise<"ended" | "same" | "unknown"> {
  try {
    const response = await fetch("/owner/sessions?view=account", {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (response.status === 401 || response.status === 403) return "ended";
    if (!response.ok) return "unknown";
    const current = parseOwnerAccount(await response.json());
    return current?.csrfToken === account.csrfToken ? "same" : "ended";
  } catch {
    return "unknown";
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
  async function signOut(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFailed(false);
    const form = event.currentTarget;
    let response: Response;
    try {
      response = await fetch(form.action, {
        method: "POST",
        body: new URLSearchParams({ _csrf: account.csrfToken }),
        cache: "no-store",
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        redirect: "error",
      });
    } catch {
      // The answer was lost, so the sign-out may have happened. A second post would then carry a token for a
      // session that no longer exists: look before sending it again.
      const session = await sessionAfterLostAnswer(account);
      if (session === "ended") {
        finishSignOut();
      } else if (session === "same") {
        form.submit();
      } else {
        setFailed(true);
        setSubmitting(false);
      }
      return;
    }
    if (response.status !== 204) {
      form.submit();
      return;
    }
    finishSignOut();
  }

  return <form action="/owner/logout" method="post" onSubmit={signOut}>
    <input name="_csrf" type="hidden" value={account.csrfToken} />
    <button className={styles.signOut} disabled={submitting} type="submit">Sign out</button>
    {failed ? <p role="alert">Couldn&apos;t sign out. Check your connection and try again.</p> : null}
  </form>;
}
