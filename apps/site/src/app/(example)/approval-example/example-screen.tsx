// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

// The app's approval page, whole, for the example on the main page. `demoOnly` makes Allow and Don't allow do nothing
// (consent-screen-client.tsx, submit); the two actions given are the ones a page needs to be drawn and are never reached.
// They are made here, in the browser's own code, because a function cannot cross from the server's page to this component.

import { ConsentScreen } from "../../../../../console/src/components/consent-screen/consent-screen-client.tsx";
import type { ConsentActionResult, ConsentScreenModel } from "../../../../../console/src/components/consent-screen/consent-screen-model.ts";

const doNothing = async (): Promise<ConsentActionResult> => ({ ok: true, redirectUrl: "" });

export function ExampleScreen({ model }: { model: ConsentScreenModel }) {
  // The app's own route gives the page a link to its technical details (apps/console/src/app/consent/page.tsx), and with one the page
  // carries that link in place of the whole request folded into it. The example has no such page and cannot be operated, so the link stays here.
  return <ConsentScreen acceptAction={doNothing} demoOnly model={model} openKinds rejectAction={doNothing} technicalHref="#" />;
}
