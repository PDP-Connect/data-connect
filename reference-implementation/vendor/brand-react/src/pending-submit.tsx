"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import React, { type ButtonHTMLAttributes, useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";

const handled = new WeakSet<Event>();
const submitting = new WeakSet<HTMLFormElement>();

/** Lock on a validated submit, after preserving the browser's submitter payload. */
export function PendingSubmit({ children, disabled, pendingLabel = "Working…", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { pendingLabel?: string }) {
  const { pending } = useFormStatus();
  const button = useRef<HTMLButtonElement>(null);
  const [pressed, setPressed] = useState(false);
  const wasPending = useRef(false);
  useEffect(() => {
    const form = button.current?.form;
    if (!form) return;
    const submit = (event: SubmitEvent) => {
      if (handled.has(event)) {
        if (!event.defaultPrevented) queueMicrotask(() => setPressed(true));
        return;
      }
      handled.add(event);
      if (submitting.has(form)) {
        event.preventDefault();
        return;
      }
      if (event.defaultPrevented) return;
      submitting.add(form);
      // React and native POST both collect named submitter values before this microtask.
      queueMicrotask(() => setPressed(true));
    };
    form.addEventListener("submit", submit);
    return () => { form.removeEventListener("submit", submit); submitting.delete(form); };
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
