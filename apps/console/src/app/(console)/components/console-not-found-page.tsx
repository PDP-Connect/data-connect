// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { buttonClass } from "./button.tsx";
import { RecordroomShellWithPalette } from "./recordroom-shell-with-palette.tsx";

export function ConsoleNotFoundPage({ href, label }: { href: string; label: string }) {
  return (
    <RecordroomShellWithPalette gateOwnerAccount={false}>
      <div className="flex max-w-xl flex-col items-start gap-4 py-16">
        <h1 className="pdpp-heading text-foreground">Page not found</h1>
        <Link className={buttonClass({ tone: "outlined" })} href={href}>
          {label}
        </Link>
      </div>
    </RecordroomShellWithPalette>
  );
}
