"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useCopyAddress } from "./use-copy-address.ts";
export function CopyAddress({ address, command = false }: { address: string; command?: boolean }) {
  const { copied, error, copy } = useCopyAddress(address);
  return (
    <>
      {/* The CopyField shape (GRAMMAR.md 5): the value, a small Copy inside the field at the right. */}
      <div className="rr-g-copy">
        <code className="rr-g-copy__value" data-command={command || undefined}>
          {address}
        </code>
        <button
          aria-label={command ? (copied ? "Command copied" : "Copy command") : undefined}
          className="rr-g-copy__button"
          onClick={() => void copy()}
          type="button"
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {error ? <p role="alert">Copy did not work. Select the address and copy it.</p> : null}
    </>
  );
}
