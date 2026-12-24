"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The download button, and the line of words under it. Which file, and which words, is downloads.ts; this file learns the visitor's device and what the
// release has, once for the page. The page passes each class, so these islands carry no styling code.

import { Fragment, useSyncExternalStore } from "react";
import { type ChipReport, deviceOf, saysIntel } from "./device.ts";
import { type Downloads, offerFor, type Offer, readDownloads } from "./downloads.ts";

// The server cannot know the computer, so the first paint is plain and the visitor's own offer arrives in the browser.
const PLAIN = offerFor(null, false, null);
let offer = PLAIN;
let started = false;
const listeners = new Set<() => void>();

async function downloads(): Promise<Downloads | null> {
  try {
    const response = await fetch("/downloads.json");
    return response.ok ? readDownloads(await response.json()) : null;
  } catch {
    return null;
  }
}

async function start() {
  const device = deviceOf(navigator.userAgent, navigator.maxTouchPoints);
  const show = (next: Offer) => {
    offer = next;
    for (const listener of listeners) listener();
  };
  show(offerFor(device, false, null));
  if (device === null || device === "phone") return;
  const chip = device === "Mac" && saysIntel((navigator as { userAgentData?: ChipReport }).userAgentData);
  const [files, intel] = await Promise.all([downloads(), chip]);
  show(offerFor(device, intel, files));
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!started) {
    started = true;
    void start();
  }
  return () => {
    listeners.delete(listener);
  };
}

const useOffer = () => useSyncExternalStore(subscribe, () => offer, () => PLAIN);

export function DownloadLink({ className, short = false }: { className: string; short?: boolean }) {
  const { button } = useOffer();
  const toComputer = button.href.startsWith("mailto:");
  return (
    <a
      className={className}
      href={button.href}
      onClick={(event) => {
        if (!toComputer || !navigator.share) return;
        event.preventDefault();
        navigator.share({ title: "DataConnect", url: window.location.origin }).catch((error: unknown) => {
          // Closing the share sheet without choosing is an AbortError. Anything else means there was no sheet: use mail.
          if (!(error instanceof DOMException && error.name === "AbortError")) window.location.assign(button.href);
        });
      }}
    >
      {short ? (toComputer ? "Send link" : "Download") : button.label}
    </a>
  );
}

export function DownloadLine({ className, linkClassName }: { className: string; linkClassName: string }) {
  return (
    <p className={className}>
      {useOffer().line.map((part, index, line) => (
        <Fragment key={typeof part === "string" ? part : part.label}>
          {index > 0 ? " " : null}
          {typeof part === "string" ? (
            part
          ) : (
            <a className={linkClassName} href={part.href}>
              {part.label}
            </a>
          )}
          {typeof part !== "string" && index < line.length - 1 ? "." : null}
        </Fragment>
      ))}
    </p>
  );
}
