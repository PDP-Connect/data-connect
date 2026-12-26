// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { PASSWORD_WINDOW_FAILED } from "./password-window-words.ts";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { requestReachability } from "./reachability-client.ts";
import { isServiceDownCode, SYSTEM_UNSUPPORTED_CODE } from "./reachability-errors.ts";
import type { OtherSignIns } from "./other-sign-ins.ts";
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
/**
 * Whether the person has just come back from the password window is a fact the browser's address holds,
 * not something this component computes. The store reads it once, when the page first subscribes, keeps
 * it (the address is cleared at once so a reload does not repeat it) and tells `onReturn` one time.
 * The first server render says "not yet", as the browser does before it subscribes.
 */
function createReturnStore(fragment: string, onReturn?: () => void) {
  let returned = false;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!returned && window.location.hash === fragment) {
        returned = true;
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
        onReturn?.();
        for (const notify of listeners) notify();
      }
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => returned,
  };
}
export function usePasswordWindow(open: OpenPasswordWindow, onReturn?: () => void, fragment = PASSWORD_SET_FRAGMENT) {
  const [store] = useState(() => createReturnStore(fragment, onReturn));
  const returned = useSyncExternalStore(store.subscribe, store.read, () => false);
  const openWindow = async () => {
    window.history.replaceState(null, "", passwordReturnUrl(window.location.pathname, window.location.search, fragment));
    return open();
  };
  return { returned, openWindow };
}
/**
 * `serviceDown` is the cause behind an unknown status when DataConnect itself is not running; a page says that once.
 * `systemUnsupported`: this system has no remote access, so asking again gives the same answer.
 */
type PasswordRead = { status: PasswordStatus; serviceDown: boolean; systemUnsupported: boolean };
async function readPasswordStatus(): Promise<PasswordRead> {
  const result = await requestReachability("/state");
  if (result.ok && result.data && typeof result.data === "object") return { status: passwordStatus(result.data), serviceDown: false, systemUnsupported: false };
  return {
    status: "unknown",
    serviceDown: !result.ok && isServiceDownCode(result.code),
    systemUnsupported: !result.ok && result.code === SYSTEM_UNSUPPORTED_CODE,
  };
}
/** What the console route says about other sign-ins; any answer it cannot give is "unknown". */
async function readOtherSignIns(): Promise<OtherSignIns> {
  try {
    const response = await fetch("/api/other-sign-ins", { cache: "no-store" });
    if (!response.ok) return "unknown";
    const body: unknown = await response.json();
    const answer = body && typeof body === "object" ? (body as { otherSignIns?: unknown }).otherSignIns : undefined;
    return answer === "yes" || answer === "no" ? answer : "unknown";
  } catch {
    return "unknown";
  }
}
/** "loading" until the answer arrives (or while `enabled` is false). */
export function useOtherSignIns(enabled: boolean, read: () => Promise<OtherSignIns> = readOtherSignIns): OtherSignIns | "loading" {
  const [others, setOthers] = useState<OtherSignIns | "loading">("loading");
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void read().then((answer) => {
      if (current) setOthers(answer);
    });
    return () => {
      current = false;
    };
  }, [enabled, read]);
  return others;
}
export function usePasswordGate(enabled: boolean, open: OpenPasswordWindow) {
  const [read, setRead] = useState<PasswordRead>({ status: "unknown", serviceDown: false, systemUnsupported: false });
  const { status, serviceDown, systemUnsupported } = read;
  const [error, setError] = useState<string | null>(null);
  const { returned, openWindow } = usePasswordWindow(open, undefined, CONNECT_PASSWORD_SET_FRAGMENT);
  const otherSignIns = useOtherSignIns(enabled && status === "missing");
  const checkAgain = useCallback(async () => {
    setRead(await readPasswordStatus());
  }, []);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    void readPasswordStatus().then((next) => {
      if (current) setRead(next);
    });
    return () => {
      current = false;
    };
  }, [enabled]);
  const setPassword = async () => {
    setError(null);
    try {
      const result = await openWindow();
      if (!result.ok) setError(result.message);
    } catch {
      setError(PASSWORD_WINDOW_FAILED);
    }
  };
  return { status, serviceDown, systemUnsupported, returned, setPassword, checkAgain, error, otherSignIns };
}
