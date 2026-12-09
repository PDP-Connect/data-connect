// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PASSWORD_WINDOW_FAILED } from "./password-window-words.ts";
import { useCallback, useEffect, useState } from "react";
import { requestReachability } from "./reachability-client.ts";
type OpenPasswordWindow = () => Promise<{ ok: true } | { ok: false; message: string }>;

const PASSWORD_SET_FRAGMENT = "#remote-access-password-set";
export const CONNECT_PASSWORD_SET_FRAGMENT = "#connect-password-set";
export type PasswordStatus = "set" | "missing" | "unknown";
export function passwordStatus(state: { passwordSet?: boolean }): PasswordStatus {
  return state.passwordSet === false ? "missing" : state.passwordSet === true ? "set" : "unknown";
}
export function passwordReturnUrl(pathname: string, search: string, fragment = PASSWORD_SET_FRAGMENT) {
  return `${pathname}${search}${fragment}`;
}
export function usePasswordWindow(open: OpenPasswordWindow, onReturn?: () => void, fragment = PASSWORD_SET_FRAGMENT) {
  const [returned, setReturned] = useState(false);
  useEffect(() => {
    if (window.location.hash !== fragment) return;
    setReturned(true);
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    onReturn?.();
  }, []);
  const openWindow = async () => {
    window.history.replaceState(null, "", passwordReturnUrl(window.location.pathname, window.location.search, fragment));
    return open();
  };
  return { returned, openWindow };
}
export function usePasswordGate(enabled: boolean, open: OpenPasswordWindow) {
  const [status, setStatus] = useState<PasswordStatus>("unknown");
  const [error, setError] = useState<string | null>(null);
  const { returned, openWindow } = usePasswordWindow(open, undefined, CONNECT_PASSWORD_SET_FRAGMENT);
  const checkAgain = useCallback(async () => {
    const result = await requestReachability("/state");
    setStatus(result.ok && result.data && typeof result.data === "object" ? passwordStatus(result.data) : "unknown");
  }, []);
  useEffect(() => { if (enabled) void checkAgain(); }, [enabled, checkAgain]);
  const setPassword = async () => {
    setError(null);
    try {
      const result = await openWindow();
      if (!result.ok) setError(result.message);
    } catch {
      setError(PASSWORD_WINDOW_FAILED);
    }
  };
  return { status, returned, setPassword, checkAgain, error };
}
