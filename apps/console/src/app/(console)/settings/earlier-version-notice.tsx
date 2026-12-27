// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Says where an earlier version left data on this computer. It offers no delete: the person decides, and does it. */
export function EarlierVersionNotice({ places }: { places: readonly string[] }) {
  if (places.length === 0) return null;
  return (
    <section aria-label="Data from an earlier version" className="rr-g-stack" role="status">
      <p className="rr-g-text-body">
        An earlier version of DataConnect left data on this computer. This version does not use it. It may include data
        you collected and saved sign-ins. It is still here: <span className="break-all">{places.join(", ")}</span>.
        Keep it, or delete those folders and files yourself.
      </p>
    </section>
  );
}
