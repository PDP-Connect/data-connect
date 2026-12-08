// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../components/navigation-trail.ts";
import type { ReactNode } from "react";
import { TaskPage } from "../../components/page-kinds.tsx";
import { ADD_SOURCE_COPY } from "./add-source-list-model.ts";

/** "Add a data source": the task's page (title, trail, lead); shared by the page and its error boundary. */
export function AddSourceTask({ children }: { children?: ReactNode }) {
  return (
    <TaskPage
      intro={ADD_SOURCE_COPY.lead}
      title={ADD_SOURCE_COPY.heading}
      trail={navTrail("/data-sources", { label: ADD_SOURCE_COPY.heading })}
    >
      {children}
    </TaskPage>
  );
}
