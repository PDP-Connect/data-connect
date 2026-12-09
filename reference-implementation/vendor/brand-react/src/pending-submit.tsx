"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import React, { type ButtonHTMLAttributes, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";

const handled = new WeakSet<Event>();
const submitting = new WeakSet<HTMLFormElement>();

/** Lock on a validated submit, after preserving the browser's submitter payload. */
export function PendingSubmit({ children, disabled, pendingLabel = "Working…", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { pendingLabel?: string }) {
  const { pending } = useFormStatus();
  const pendingNow = useRef(pending);
  // Kept for the native submit listener below, which reads it between renders.
  useLayoutEffect(() => {
    pendingNow.current = pending;
  }, [pending]);
  const button = useRef<HTMLButtonElement>(null);
  const [pressed, setPressed] = useState(false);
  const wasPending = useRef(false);
  useEffect(() => {
    const form = button.current?.form;
    if (!form) return;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const reset = () => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      submitting.delete(form);
      setPressed(false);
    };
    const deferLock = (event: SubmitEvent) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        // Delegated React handlers may cancel after our native listener runs.
        // React actions use useFormStatus; a cancelled native submit never locks.
        if (event.defaultPrevented) {
          submitting.delete(form);
          return;
        }
        setPressed(true);
      }, 0);
      timers.add(timer);
    };
    const submit = (event: SubmitEvent) => {
      if (handled.has(event)) {
        if (!event.defaultPrevented) deferLock(event);
        return;
      }
      handled.add(event);
      if (pendingNow.current || submitting.has(form)) {
        event.preventDefault();
        return;
      }
      if (event.defaultPrevented) return;
      submitting.add(form);
      // React and native POST both collect named submitter values before this task.
      deferLock(event);
    };
    // Browsers also fire pageshow on first load; only a history restore unlocks.
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) reset();
    };
    form.addEventListener("submit", submit);
    const view = form.ownerDocument.defaultView;
    view?.addEventListener("pageshow", restored);
    return () => {
      form.removeEventListener("submit", submit);
      view?.removeEventListener("pageshow", restored);
      for (const timer of timers) clearTimeout(timer);
      submitting.delete(form);
    };
  }, []);
  useEffect(() => {
    if (pending) wasPending.current = true;
    else if (wasPending.current) {
      wasPending.current = false;
      if (button.current?.form) submitting.delete(button.current.form);
      setPressed(false);
    }
  }, [pending]);
  const busy = pending || pressed;
  return <button {...props} ref={button} type="submit" disabled={disabled || busy} aria-busy={busy || undefined}>{busy ? pendingLabel : children}</button>;
}
