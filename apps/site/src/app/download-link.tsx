"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The download button. It names the computer the visitor is on; on a phone it stays plain, because the
// installers are for a Mac, a Windows PC or a Linux PC. The page passes the button's class so this island
// carries no styling code.

import { useEffect, useState } from "react";

const RELEASES = "https://github.com/PDP-Connect/data-connect/releases/latest";

function computerName(): string | null {
  const agent = navigator.userAgent;
  if (/iPhone|iPad|iPod|Android/i.test(agent)) return null;
  if (/Mac/i.test(agent)) return "Mac";
  if (/Windows/i.test(agent)) return "Windows";
  if (/Linux|X11/i.test(agent)) return "Linux";
  return null;
}

export function DownloadLink({ className }: { className: string }) {
  const [computer, setComputer] = useState<string | null>(null);
  useEffect(() => setComputer(computerName()), []);
  return (
    <a className={className} href={RELEASES}>
      {computer ? `Download for ${computer}` : "Download DataConnect"}
    </a>
  );
}
