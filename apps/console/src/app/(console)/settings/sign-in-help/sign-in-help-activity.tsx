// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { PersonZone } from "../../history/day-cut.ts";
import { personDateTime, } from "../../history/day-cut.ts";
import type { SignInHelpEvent } from "./sign-in-help-words.ts";
import { activitySentence, } from "./sign-in-help-words.ts";

/** Activity › "Sign-in help": every link the reader made or that was for them, newest first. Nothing when there are none. */
export function SignInHelpActivity({
  events,
  zone,
  language,
  now,
}: {
  events: readonly SignInHelpEvent[];
  zone: PersonZone;
  language: string;
  now: number;
}) {
  if (events.length === 0) {
    return null;
  }
  return (
    <section aria-labelledby="sign-in-help-activity" className="rr-g-stack">
      <h2 id="sign-in-help-activity">Sign-in help</h2>
      <ul className="rr-g-stack">
        {events.map((event) => (
          <li key={event.id}>
            <p>{activitySentence(event)}</p>
            <p className="rr-g-second">{personDateTime(event.at * 1000, zone, language, now)}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}
