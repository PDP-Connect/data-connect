// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { TaskPage } from "../components/page-kinds.tsx";
import { EmptyRows, Row, RowGroup } from "../components/row.tsx";
import { buttonClass } from "../components/button.tsx";
import Link from "next/link";
import type { AppAccess } from "../grants/app-access.ts";
import { assistantInstructions, claudeCodeCommand } from "./assistant-instructions.ts";
import { CopyAddress } from "./copy-address.tsx";
import { addressReach, mcpEndpoint, needsRemoteAccess } from "./remote-access.ts";
/** The assistants that run on the internet, so they cannot use an address that only works on this network. */
const REMOTE_ONLY_ASSISTANTS = new Set(["ChatGPT", "Claude"]);

const TRAIL = [{ href: "/grants", label: "Apps" }, { label: "Connect an app" }];

export function ConnectView({ origin, apps }: { origin: string; apps: AppAccess[] }) {
  const newest = apps[0];
  // GRAMMAR.md 6: a page blocked on one thing opens with "Before you start" and that one row.
  if (addressReach(origin).kind === "unusable") {
    return (
      <TaskPage title="Connect an app" trail={TRAIL}>
        <RowGroup label="Before you start">
          <Row href="/settings/remote-access" name="Set up remote access" second="DataConnect does not have a usable address yet." />
        </RowGroup>
      </TaskPage>
    );
  }
  const needsRemote = needsRemoteAccess(origin);
  return (
    <TaskPage
      intro="Give your assistant the address below. It will then ask you, on a DataConnect page, what it may read."
      technical="/connect/technical"
      title="Connect an app"
      trail={TRAIL}
    >
      {needsRemote ? (
        <RowGroup
          label="Before you start"
          note={`ChatGPT and Claude can't reach this DataConnect yet. Its address ${addressReach(origin).phrase ?? "only works on your own network"}.`}
        >
          <Row href="/settings/remote-access" name="Set up remote access" second="Remote access gives this DataConnect an address on the internet that only apps you approve can use." />
          <p className="rr-g-second">Apps on this computer, such as Claude Code, can already use the address below.</p>
        </RowGroup>
      ) : null}
      <RowGroup label="1. Copy your address">
        <CopyAddress address={mcpEndpoint(origin)} />
      </RowGroup>
      <RowGroup label="2. Add it to your assistant">
        {assistantInstructions.map((assistant) => {
          const remoteOnly = needsRemote && REMOTE_ONLY_ASSISTANTS.has(assistant.name);
          return (
            <Row
              action={assistant.help ? (
                <a aria-label={`${assistant.name}'s help`} className={buttonClass()} href={assistant.help} rel="noreferrer" target="_blank">
                  Help
                </a>
              ) : undefined}
              key={assistant.name}
              label="assistant"
              name={assistant.name}
              second={remoteOnly ? (
                <>
                  Not available until remote access is on.{" "}
                  <Link className="underline underline-offset-4" href="/settings/remote-access">
                    Set up remote access
                  </Link>
                </>
              ) : undefined}
            >
              {remoteOnly ? null : (
                <div className="rr-g-stack">
                  <ol className="rr-g-steps">
                    {assistant.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                  {assistant.name === "Claude Code" ? <CopyAddress address={claudeCodeCommand(origin)} command /> : null}
                </div>
              )}
            </Row>
          );
        })}
      </RowGroup>
      <RowGroup label="3. Say what it may read">
        <p>Your assistant opens a DataConnect page. Tick what it may read and press Allow.</p>
      </RowGroup>
      <RowGroup label="Did it work?">
        {newest ? (
          <Row
            href="/grants"
            name={apps.length > 1
              ? `${newest.name} and ${apps.length - 1} other app${apps.length === 2 ? "" : "s"} are connected.`
              : `${newest.name} is connected. It can read ${newest.sources.join(", ")}.`}
            second="See your apps"
          />
        ) : (
          <EmptyRows note="No app is connected yet." />
        )}
        {newest ? (
          <p className="rr-g-second">
            Now ask it something only your data can answer, for example: “What did I spend on groceries last month?”
          </p>
        ) : null}
      </RowGroup>
    </TaskPage>
  );
}
