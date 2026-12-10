"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { SupportCopy } from "../components/support-copy.tsx";
import { Body, Caption, Eyebrow, IcInput } from "@pdpp/brand-react";
import { formatRelative } from "@pdpp/display";
import { CopyButton } from "@pdpp/operator-ui/components/copy-button";
import { Field } from "../components/field.tsx";
import { useActionState, useState } from "react";
import { type PersonDateSettings, usePersonDate } from "../history/person-date-context.tsx";
import { pdppLocalCollectorEnrollCommand, pdppLocalCollectorRunCommand } from "@/lib/pdpp-cli-command.ts";
import { createEnrollmentCodeAction } from "./actions.ts";
import { Button } from "../components/button.tsx";
import { Row } from "../components/row.tsx";
import { collectorSetupRequirements, type CollectorRuntimeRequirements } from "../lib/collector-setup-requirements.ts";


function relativeExpiry(value: string, person: PersonDateSettings): string {
  return formatRelative(value, Date.now(), person);
}

export function EnrollmentForm({
  collectorConnectorIds,
  referenceBaseUrl,
  defaultConnectorId,
  runtimeRequirementsByKey,
  practice = false,
}: {
  /**
   * Enrollment keys of the connectors this server can enroll a local collector
   * for, read from the server's connector templates by the page. The "other
   * connectors" run commands list these.
   */
  collectorConnectorIds: readonly string[];
  referenceBaseUrl: string;
  runtimeRequirementsByKey?: Readonly<Record<string, CollectorRuntimeRequirements>>;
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
  const requirements = state.ok === true
    ? collectorSetupRequirements(runtimeRequirementsByKey?.[state.code.connector_id])
    : null;
  if (state.ok === true) {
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
          <IcInput defaultValue={defaultConnectorId} id="collector-connector" name="connector_id" placeholder={collectorConnectorIds[0]} required />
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
          <Caption as="p" className="text-destructive">Could not create a setup code. Try again.</Caption>
          <SupportCopy kind="action_failed" />
        </div>
      ) : null}
      {state.ok === true && enrollCommand && runCommand ? (
        <div className="mt-4 space-y-3 rounded-md border border-border/80 bg-background/60 p-3">
          <div>
            <Eyebrow as="div" className="text-muted-foreground">Setup code</Eyebrow>
            <div className="mt-1 flex min-w-0 items-center gap-2">
              <Body as="code" className="min-w-0 break-all font-mono text-foreground">
                {state.code.enrollment_code}
              </Body>
              <CopyButton ariaLabel="Copy setup code" value={state.code.enrollment_code} />
            </div>
            <Caption as="p" className="mt-1 text-muted-foreground">Expires {relativeExpiry(state.code.expires_at, person)}</Caption>
          </div>

          <div className="mt-3">
            <div className="mt-3 space-y-3">

          {requirements ? (
            <section className="rounded-md border border-attention/40 bg-attention/10 px-3 py-2">
              <Eyebrow as="h2">What this needs</Eyebrow>
              <ul className="rr-g-group__body">
                {requirements.tools.map((tool) => (
                  <li key={tool.name}>
                    <Row
                      label="required-tool"
                      name={tool.name}
                      second={<>{tool.purpose}{tool.install_hint ? ` ${tool.install_hint}` : null}</>}
                    />
                  </li>
                ))}
                {requirements.paths.map((path) => (
                  <li key={path}>
                    <Row label="required-path" name={<>Reads <code>{path}</code></>} />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <div>
            <Eyebrow as="div" className="text-muted-foreground">1. Enroll the device that has the data</Eyebrow>
            <Caption as="p" className="mt-1 text-muted-foreground">
              Run this <code className="font-mono">@pdpp/local-collector</code> command on the device with the data. It
              exchanges the code for a credential and prints it as JSON: save the{" "}
              <code className="font-mono">device_id</code>, <code className="font-mono">device_token</code>, and{" "}
              <code className="font-mono">source_instance_id</code> values it returns &mdash; you will pass them to the
              next command. Never log or paste the token anywhere else.
            </Caption>
            <div className="mt-2 flex min-w-0 items-center gap-2 rounded-md border border-border/70 bg-muted/30 px-3 py-2">
              <Caption as="code"
                className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-foreground"
                data-testid="collector-enroll-command"
              >
                {enrollCommand}
              </Caption>
              <CopyButton ariaLabel="Copy @pdpp/local-collector enroll command" value={enrollCommand} />
            </div>
          </div>

          <div>
            <Eyebrow as="div" className="text-muted-foreground">2. Start syncing</Eyebrow>
            <Caption as="p" className="mt-1 text-muted-foreground">
              Use the three values from step 1's output. The collector resumes from its saved state, so running it again
              is safe.
            </Caption>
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
                      <Caption as="div" className="text-muted-foreground">
                        <code className="font-mono">{state.code.connector_id}</code>
                      </Caption>
                      <CopyButton
                        ariaLabel={`Copy @pdpp/local-collector run command for ${state.code.connector_id}`}
                        value={fullCommand}
                      />
                    </div>
                    <Caption as="pre"
                      className="mt-2 min-w-0 overflow-x-auto whitespace-pre font-mono text-foreground"
                      data-testid={`collector-run-command-${state.code.connector_id}`}
                    >
                      {fullCommand}
                    </Caption>
                  </div>
                );
              })()}
            </div>
          </div>

          <div>
            <Button tone="link"
              className="pdpp-caption text-foreground underline underline-offset-2"
              onClick={() => setShowOtherConnectors((prev) => !prev)}
              type="button"
            >
              {showOtherConnectors ? "Hide" : "Show"} run commands for other data sources
            </Button>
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
                          <Caption as="div" className="text-muted-foreground">
                            <code className="font-mono">{connectorId}</code>
                          </Caption>
                          <CopyButton
                            ariaLabel={`Copy @pdpp/local-collector run command for ${connectorId}`}
                            value={fullCommand}
                          />
                        </div>
                        <Caption as="pre"
                          className="mt-2 min-w-0 overflow-x-auto whitespace-pre font-mono text-foreground"
                          data-testid={`collector-run-command-${connectorId}`}
                        >
                          {fullCommand}
                        </Caption>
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
