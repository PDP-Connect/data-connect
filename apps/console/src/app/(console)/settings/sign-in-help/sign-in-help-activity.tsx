// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { RowGroup, RowList } from "../../components/row.tsx";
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
    <RowGroup id="sign-in-help-activity" label="Sign-in help">
      <RowList
        rows={events.map((event) => ({
          id: event.id,
          label: "sign-in-help-event",
          time: personDateTime(event.at * 1000, zone, language, now),
          title: activitySentence(event),
        }))}
      />
    </RowGroup>
  );
}
