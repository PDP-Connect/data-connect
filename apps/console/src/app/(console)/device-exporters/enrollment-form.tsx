"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { SupportCopy } from "../components/support-copy.tsx";
import { IcInput } from "@pdpp/brand-react";
import { formatRelative } from "@pdpp/display";
import { CopyButton } from "@pdpp/operator-ui/components/copy-button";
import { Field } from "../components/field.tsx";
import { useActionState, useState } from "react";
import { type PersonDateSettings, usePersonDate } from "../history/person-date-context.tsx";
import { pdppLocalCollectorEnrollCommand, pdppLocalCollectorRunCommand } from "@/lib/pdpp-cli-command.ts";
import { createEnrollmentCodeAction } from "./actions.ts";
import { Button } from "../components/button.tsx";

const MACOS_ONLY_LOCAL_COLLECTOR_CONNECTORS = ["imessage", "apple-photos"] as const;
const EXTERNAL_TOOL_LOCAL_COLLECTOR_CONNECTORS = ["google-messages", "signal"] as const;

function relativeExpiry(value: string, person: PersonDateSettings): string {
  return formatRelative(value, Date.now(), person);
}

function isMacosOnlyLocalCollectorConnector(connectorId: string): boolean {
  return (MACOS_ONLY_LOCAL_COLLECTOR_CONNECTORS as readonly string[]).includes(connectorId);
}

function isExternalToolLocalCollectorConnector(connectorId: string): boolean {
  return (EXTERNAL_TOOL_LOCAL_COLLECTOR_CONNECTORS as readonly string[]).includes(connectorId);
}

export function EnrollmentForm({
  collectorConnectorIds,
  referenceBaseUrl,
  defaultConnectorId,
  practice = false,
}: {
  /**
   * Enrollment keys of the connectors this server can enroll a local collector
   * for, read from the server's connector templates by the page. The "other
   * connectors" run commands list these.
   */
  collectorConnectorIds: readonly string[];
  referenceBaseUrl: string;
  /**
   * Optional connector key to prefill the `connector_id` field. The Connect
   * "Add source" entry point deep-links here with `?connector=claude-code`
   * (or `codex`) so the supported-connector path is a real, ready-to-submit flow
   * rather than landing the owner on an empty form. The page validates the value
   * against the supported set before passing it; an unsupported/absent value
   * leaves the field empty.
   */
  defaultConnectorId?: string;
  practice?: boolean;
}) {
  const person = usePersonDate();
  const [state, formAction, pending] = useActionState(createEnrollmentCodeAction, { ok: null });
  const [showOtherConnectors, setShowOtherConnectors] = useState(false);

  let enrollCommand: string | null = null;
  let runCommand: string | null = null;
  let isMacosOnly = false;
  let isExternalTool = false;
  if (state.ok === true) {
    isMacosOnly = isMacosOnlyLocalCollectorConnector(state.code.connector_id);
    isExternalTool = isExternalToolLocalCollectorConnector(state.code.connector_id);
    enrollCommand = pdppLocalCollectorEnrollCommand({
      baseUrl: referenceBaseUrl,
      code: state.code.enrollment_code,
      deviceLabel: state.deviceLabel,
    });
    runCommand = pdppLocalCollectorRunCommand({ baseUrl: referenceBaseUrl, connectorId: state.code.connector_id });
  }

  return (
    <div className="rr-g-stack">
      <p className="rr-g-second">Create a short-lived code to set up a collector on another device.</p>
      <form action={formAction} className="rr-g-form">
        <Field id="collector-connector" label="Data source">
          <IcInput defaultValue={defaultConnectorId} id="collector-connector" name="connector_id" placeholder="claude-code" required />
        </Field>
        <Field id="collector-binding" label="Name on device">
          <IcInput id="collector-binding" name="local_binding_name" placeholder="personal-laptop" required />
        </Field>
        <Field id="collector-display" label="Device name">
          <IcInput id="collector-display" name="display_name" placeholder="the owner's laptop" />
        </Field>
        <input name="expires_in_seconds" type="hidden" value="900" />
        <div className="rr-g-form__submit">
          <Button tone="filled" disabled={pending || practice} type="submit">
            {pending ? "Creating…" : "Create setup code"}
          </Button>
        </div>
      </form>

      {state.ok === false ? (
        <div className="mt-3">
          <p className="pdpp-caption text-destructive">Could not create a setup code. Try again.</p>
          <SupportCopy kind="action_failed" />
        </div>
      ) : null}
      {state.ok === true && enrollCommand && runCommand ? (
        <div className="mt-4 space-y-3 rounded-md border border-border/80 bg-background/60 p-3">
          <div>
            <div className="pdpp-eyebrow text-muted-foreground">Setup code</div>
            <div className="mt-1 flex min-w-0 items-center gap-2">
              <code className="pdpp-body min-w-0 break-all font-mono text-foreground">
                {state.code.enrollment_code}
              </code>
              <CopyButton ariaLabel="Copy setup code" value={state.code.enrollment_code} />
            </div>
            <p className="pdpp-caption mt-1 text-muted-foreground">Expires {relativeExpiry(state.code.expires_at, person)}</p>
          </div>

          <div className="mt-3">
            <div className="mt-3 space-y-3">

          {isMacosOnly ? (
            <div
              className="rounded-md border border-attention/40 bg-attention/10 px-3 py-2"
              data-testid="collector-macos-requirements"
            >
              {state.code.connector_id === "apple-photos" ? (
                <p className="pdpp-caption text-foreground">
                  <strong>Requires a physical Mac and a manual export.</strong> First, in Photos.app on the Mac with
                  your library: select the photos/albums you want, then{" "}
                  <strong>File &rarr; Export &rarr; Export Unmodified Originals</strong>, and save into{" "}
                  <code className="font-mono">~/.pdpp/imports/apple_photos/</code> (or set{" "}
                  <code className="font-mono">APPLE_PHOTOS_EXPORT_DIR</code> to a different folder before running the
                  command below). This data source reads that exported folder &mdash; it does not read the Photos library
                  database directly.
                </p>
              ) : (
                <p className="pdpp-caption text-foreground">
                  <strong>Requires a physical Mac.</strong> iMessage reads{" "}
                  <code className="font-mono">~/Library/Messages/chat.db</code>, which only exists on macOS &mdash; this
                  cannot run on Linux/Windows or in a container. It also needs <strong>Full Disk Access</strong> for the
                  terminal (or Node binary) running the command: System Settings &rarr; Privacy &amp; Security &rarr;
                  Full Disk Access &rarr; enable your terminal app, then restart it. Without Full Disk Access, chat.db
                  reads fail with a permissions error even though the file path is correct.
                </p>
              )}
            </div>
          ) : null}

          {isExternalTool ? (
            <div
              className="rounded-md border border-attention/40 bg-attention/10 px-3 py-2"
              data-testid="collector-external-tool-requirements"
            >
              <p className="pdpp-caption text-foreground">
                <strong>Requires the external `gmcli` tool and a one-time QR pairing, done by you first.</strong>{" "}
                Install <code className="font-mono">gmcli</code> from{" "}
                <code className="font-mono">github.com/johnlindquist/gmkit</code> (AGPL-3.0; this data source uses it as
                a subprocess and never bundles or imports its code) and put it on your PATH, or set{" "}
                <code className="font-mono">GMCLI_BIN</code> to its absolute path. Then run{" "}
                <code className="font-mono">gmcli auth</code> yourself, interactively, to QR-pair with your Android
                phone &mdash; this data source cannot do that step for you. The phone must stay online and reachable for
                gmcli to sync, and pairing expires after roughly 14 days of inactivity (re-run{" "}
                <code className="font-mono">gmcli auth</code> to re-pair). Only after pairing succeeds will the command
                below produce real records.
              </p>
            </div>
          ) : null}

          <div>
            <div className="pdpp-eyebrow text-muted-foreground">1. Enroll the device that has the data</div>
            <p className="pdpp-caption mt-1 text-muted-foreground">
              Run this <code className="font-mono">@pdpp/local-collector</code> command on the device with the data. It
              exchanges the code for a credential and prints it as JSON: save the{" "}
              <code className="font-mono">device_id</code>, <code className="font-mono">device_token</code>, and{" "}
              <code className="font-mono">source_instance_id</code> values it returns &mdash; you will pass them to the
              next command. Never log or paste the token anywhere else.
            </p>
            <div className="mt-2 flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2">
              <code
                className="pdpp-caption min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-foreground"
                data-testid="collector-enroll-command"
              >
                {enrollCommand}
              </code>
              <CopyButton ariaLabel="Copy @pdpp/local-collector enroll command" value={enrollCommand} />
            </div>
          </div>

          <div>
            <div className="pdpp-eyebrow text-muted-foreground">2. Start syncing</div>
            <p className="pdpp-caption mt-1 text-muted-foreground">
              Use the three values from step 1's output. The collector resumes from its saved state, so running it again
              is safe.
            </p>
            <div className="mt-2 space-y-2">
              {(() => {
                const fullCommand = [
                  "PDPP_LOCAL_DEVICE_ID=<device_id> \\",
                  "PDPP_LOCAL_DEVICE_TOKEN=<device_token> \\",
                  "PDPP_CONNECTION_ID=<source_instance_id> \\",
                  runCommand,
                ].join("\n");
                return (
                  <div className="rounded-md border border-border/70 bg-muted/30 p-3">
                    <div className="flex min-w-0 items-baseline justify-between gap-2">
                      <div className="pdpp-caption text-muted-foreground">
                        <code className="font-mono">{state.code.connector_id}</code>
                      </div>
                      <CopyButton
                        ariaLabel={`Copy @pdpp/local-collector run command for ${state.code.connector_id}`}
                        value={fullCommand}
                      />
                    </div>
                    <pre
                      className="pdpp-caption mt-2 min-w-0 overflow-x-auto whitespace-pre font-mono text-foreground"
                      data-testid={`collector-run-command-${state.code.connector_id}`}
                    >
                      {fullCommand}
                    </pre>
                  </div>
                );
              })()}
            </div>
          </div>

          <div>
            <button
              className="pdpp-caption text-foreground underline underline-offset-2"
              onClick={() => setShowOtherConnectors((prev) => !prev)}
              type="button"
            >
              {showOtherConnectors ? "Hide" : "Show"} run commands for other data sources
            </button>
            {showOtherConnectors ? (
              <div className="mt-3 space-y-2">
                {collectorConnectorIds.filter((connectorId) => connectorId !== state.code.connector_id).map(
                  (connectorId) => {
                    const otherRunCommand = pdppLocalCollectorRunCommand({ baseUrl: referenceBaseUrl, connectorId });
                    const fullCommand = [
                      "PDPP_LOCAL_DEVICE_ID=<device_id> \\",
                      "PDPP_LOCAL_DEVICE_TOKEN=<device_token> \\",
                      "PDPP_CONNECTION_ID=<source_instance_id> \\",
                      otherRunCommand,
                    ].join("\n");
                    return (
                      <div className="rounded-md border border-border/70 bg-muted/30 p-3" key={connectorId}>
                        <div className="flex min-w-0 items-baseline justify-between gap-2">
                          <div className="pdpp-caption text-muted-foreground">
                            <code className="font-mono">{connectorId}</code>
                          </div>
                          <CopyButton
                            ariaLabel={`Copy @pdpp/local-collector run command for ${connectorId}`}
                            value={fullCommand}
                          />
                        </div>
                        <pre
                          className="pdpp-caption mt-2 min-w-0 overflow-x-auto whitespace-pre font-mono text-foreground"
                          data-testid={`collector-run-command-${connectorId}`}
                        >
                          {fullCommand}
                        </pre>
                      </div>
                    );
                  }
                )}
              </div>
            ) : null}
            </div>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
