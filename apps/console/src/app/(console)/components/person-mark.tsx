// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { useState } from "react";

/** A stored sign-in picture from this install, or initials if absent or unreadable. */
export function PersonMark({
  name,
  personId,
  hasPicture,
  pictureClassName,
  initialsClassName,
}: {
  name: string;
  personId: string | null | undefined;
  hasPicture: boolean | undefined;
  pictureClassName?: string | undefined;
  initialsClassName?: string | undefined;
}) {
  const picture = hasPicture && personId ? `/owner/people/${encodeURIComponent(personId)}/picture` : null;
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  if (picture && failedPicture !== picture) {
    return (
      <img alt={name} className={pictureClassName} onError={() => setFailedPicture(picture)} src={picture} />
    );
  }

  const initials = name.trim().split(/\s+/u).slice(0, 2).map((part) => Array.from(part)[0]?.toUpperCase()).join("");
  return <span aria-hidden="true" className={initialsClassName} data-person-initials="">{initials}</span>;
}
