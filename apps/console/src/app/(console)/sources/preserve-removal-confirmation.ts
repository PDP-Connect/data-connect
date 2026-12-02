// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

function preventReset(event: Event) {
  event.preventDefault();
}

// A removal that returns an error leaves the confirmation open for retry.
// React calls form.reset() with its event system paused, so listen on the form itself.
export function preserveRemovalConfirmation(form: HTMLFormElement | null) {
  if (!form) return;
  form.addEventListener("reset", preventReset);
  return () => form.removeEventListener("reset", preventReset);
}
