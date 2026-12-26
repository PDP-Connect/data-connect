// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { FileExportInstructions } from "pdpp-reference-implementation/connection-setup-plan";
import { OpenExternalLink } from "@/app/(console)/components/open-external-link.tsx";
import { exportInstructions, oneSentencePerLine } from "../../connect/manual-upload/[connectorId]/manual-upload-steps.ts";

const secureLink = (href: string | null) => (href?.startsWith("https://") ? href : null);

/** What to export, and how, for a source that reads a folder the person fills. It only informs: nothing is uploaded here. */
export function FolderExportHelp({ help }: { help?: FileExportInstructions | null | undefined }) {
  if (!help) return null;
  const { links, steps } = exportInstructions(
    help.acquisitionMethods.map(({ helpUrl, ...method }) => ({ ...method, help_url: secureLink(helpUrl) }))
  );
  const helpUrl = secureLink(help.helpUrl);
  const general = helpUrl ? [{ href: helpUrl, label: "Export instructions" }] : [];
  // Two ways to export may name the same page: it is linked once, by its first name.
  const allLinks = [...links, ...general].filter((link, index, all) => all.findIndex(({ href }) => href === link.href) === index);
  return (
    <div className="rr-g-stack" data-testid="folder-export-help">
      {help.label ? <p>{help.label}</p> : null}
      {help.description ? <p className="rr-g-second">{help.description}</p> : null}
      {steps.flatMap(oneSentencePerLine).map((sentence, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of sentences; the same sentence may repeat.
        <p className="rr-g-second" key={`${index}-${sentence}`}>{sentence}</p>
      ))}
      {help.helpText ? <p className="rr-g-second">{help.helpText}</p> : null}
      {allLinks.map((link) => (
        <p key={link.href}>
          <OpenExternalLink href={link.href} rel="noopener noreferrer" target="_blank">{link.label}</OpenExternalLink>
        </p>
      ))}
    </div>
  );
}
