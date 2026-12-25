// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Says where an earlier version left data on this computer. It offers no delete: the person decides, and does it. */
export function EarlierVersionNotice({ folders }: { folders: readonly string[] }) {
  if (folders.length === 0) return null;
  return (
    <section aria-label="Data from an earlier version" className="rr-g-stack" role="status">
      <p className="rr-g-text-body">
        An earlier version of DataConnect left data on this computer. This version does not use it. It includes data you
        collected and may include saved sign-ins. It is still here: <span className="break-all">{folders.join(", ")}</span>.
        Keep it, or delete those folders yourself.
      </p>
    </section>
  );
}
