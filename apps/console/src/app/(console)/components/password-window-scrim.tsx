"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

/** Sent by the desktop app to this page while its separate password window is open. */
export const PASSWORD_WINDOW_OPENED_EVENT = "dataconnect:password-window-opened";
export const PASSWORD_WINDOW_CLOSED_EVENT = "dataconnect:password-window-closed";

/**
 * The desktop password window is its own window, so the page cannot draw it.
 * While it is open the page behind it gets the product's standard overlay, so
 * step labels and buttons do not show through next to the dialog.
 */
export function PasswordWindowScrim() {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const show = () => setOpen(true);
    const hide = () => setOpen(false);
    window.addEventListener(PASSWORD_WINDOW_OPENED_EVENT, show);
    window.addEventListener(PASSWORD_WINDOW_CLOSED_EVENT, hide);
    return () => {
      window.removeEventListener(PASSWORD_WINDOW_OPENED_EVENT, show);
      window.removeEventListener(PASSWORD_WINDOW_CLOSED_EVENT, hide);
    };
  }, []);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-scrim"
      data-password-window-scrim=""
      role="status"
    >
      <p className="rr-g-text-body rounded-lg bg-background px-4 py-3 shadow-xl">
        Set your password in the other window.
      </p>
    </div>
  );
}
