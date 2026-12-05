// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useRouter } from "next/navigation";
import { Button } from "../button.tsx";
export function SkipSetup() {
  const router = useRouter();
  return (
    <Button
      tone="link"
      onClick={() => {
        document.cookie = "dc-setup-skipped=1; Path=/; Max-Age=31536000; SameSite=Lax";
        router.refresh();
      }}
    >
      Skip setup
    </Button>
  );
}
