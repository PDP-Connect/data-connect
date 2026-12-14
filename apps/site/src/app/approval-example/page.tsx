// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The approval page of the "You hold the keys" picture, as a page of its own: the app's whole page for the practice person's
// request (approval-example.ts), drawn by the app's own component. The main page shows it in a frame (page.tsx, "trust").

import { approvalLabels } from "@pdpp/display";
import type { Metadata } from "next";
import { approvalExampleModel } from "../approval-example.ts";
import { ExampleScreen } from "./example-screen.tsx";
import { FOLLOW_THEME, LEAVE_UNFRAMED, startAt } from "./frame-scripts.ts";

// Not a request anyone made: it is never indexed or followed, and the page is not in any list of pages.
export const metadata: Metadata = {
  robots: { follow: false, index: false },
  title: "Example of an approval page (not a real request)",
};

export default async function Page() {
  const model = await approvalExampleModel();
  return (
    <>
      <ExampleScreen model={model} />
      <script dangerouslySetInnerHTML={{ __html: LEAVE_UNFRAMED }} />
      <script dangerouslySetInnerHTML={{ __html: startAt(approvalLabels.read) }} />
      <script dangerouslySetInnerHTML={{ __html: FOLLOW_THEME }} />
    </>
  );
}
