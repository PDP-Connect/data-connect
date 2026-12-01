// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { TaskPage } from "../page-kinds.tsx";
import { Steps } from "../steps.tsx";
import { Row } from "../row.tsx";
import { buttonClass } from "../button.tsx";
import { ConnectorMark } from "../connector-mark.tsx";
import { AssistantRows } from "../../connect/assistant-rows.tsx";
import { SourceStatusText } from "../source-status-text.tsx";
import { StateMark } from "../state-mark.tsx";
import { sourceRecordCountLabel } from "../../lib/source-record-count.ts";
import type { HomeData } from "./standing-view-model.ts";
import { ADD_SOURCE_INTRO } from "./home-copy.ts";
import { SkipSetup } from "./skip-setup.tsx";
export function HomeSetup({ data }: { data: HomeData }) {
  const noSources = data.firstRun || data.noSources;
  const sources = [...data.dataSources, ...data.needingSources];
  const needingSources = data.needingSources.length;
  return (
    <TaskPage
      title="Set up DataConnect"
      intro="Connect your data, connect your assistant, then ask it something only your data can answer."
    >
      <Steps
        steps={[
          {
            title: "Add a data source",
            state: noSources ? "current" : "done",
            content: noSources ? (
              <>
                <p className="rr-g-second">
                  {ADD_SOURCE_INTRO} Later you choose which apps and assistants may read it.
                </p>
                <div className="rr-g-buttons">
                  {data.offeredSources.map((source) => (
                    <ConnectorMark key={source.iconId} connectorId={source.iconId} name={source.name} />
                  ))}
                </div>
                <Link className={buttonClass({ tone: "filled", size: "large" })} href={data.addSourceHref}>
                  Add a data source
                </Link>
              </>
            ) : (
              <>
                {data.setupSourceCount > 2 ? (
                  <Row
                    name={`${data.setupSourceCount} data sources`}
                    href={data.sourcesHref}
                    second={needingSources > 0 ? <StateMark tone="attention">{needingSources} need you</StateMark> : undefined}
                  />
                ) : sources.map((source) => {
                  const action = source.status.needsYou ? source.status.action?.label : undefined;
                  return (
                    <Row
                      key={source.id}
                      name={source.name}
                      href={source.href}
                      mark={<ConnectorMark connectorId={source.source.connector_id} name={source.name} />}
                      second={<>
                        <SourceStatusText status={source.status} />
                        {action ? ` · ${action}` : null}
                      </>}
                      time={action ? undefined : sourceRecordCountLabel(source.source)}
                    />
                  );
                })}
                <Row name="Add another" href={data.addSourceHref} add />
              </>
            ),
          },
          {
            title: "Connect your assistant",
            state: noSources ? "later" : "current",
            content: noSources ? undefined : <AssistantRows />,
          },
          { title: "Ask it something", state: "later" },
        ]}
      />
      <SkipSetup />
    </TaskPage>
  );
}
