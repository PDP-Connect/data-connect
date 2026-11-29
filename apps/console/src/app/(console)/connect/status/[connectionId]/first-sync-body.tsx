// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../../../components/pending-button.tsx";
import { TechnicalDetailsLink } from "../../../components/technical-details-link.tsx";
import { type ConnectorIconLike } from "@pdpp/brand-react";
import { Row, RowGroup } from "../../../components/row.tsx";
import Link from "next/link";
import type { ReactNode } from "react";
import {
	ConnectTask,
	ConnectWorkingMark,
	WentWrong,
} from "../../../sources/add/connect-parts.tsx";
import { EMPTY_FIRST_SYNC_CHECK } from "../../../lib/sync-cause.ts";
import { recordCountLabel } from "../../../lib/record-count-label.ts";
import { sourceDetailHref } from "./connect-status-links.ts";
import {
	type FirstSyncOutcome,
	headlineFor,
	type OutcomeLink,
} from "./first-sync-outcome.ts";

function LinkButton({
	link,
	primary,
}: {
	link: OutcomeLink;
	primary: boolean;
}) {
	return (
		<Link
			className={buttonClass({ tone: primary ? "filled" : "outlined" })}
			href={link.href}
		>
			{link.label}
		</Link>
	);
}

const recordsLine = recordCountLabel;

/** What arrived, in the list style of "What is here" on a data source's page. */
function ArrivedList({
	collected,
	connectionId,
	missing = [],
}: {
	collected: Extract<FirstSyncOutcome, { kind: "worked" }>["collected"];
	connectionId: string;
	/** Kinds that did not come, each on its own row with its cause. */
	missing?: Extract<FirstSyncOutcome, { kind: "partial" }>["missing"];
}) {
	if (collected.length === 0 && missing.length === 0) return null;
	const label = missing.length > 0 ? "What arrived and what did not" : "What arrived";
	return (
		<div className="rr-g-contents" data-testid="collected-kinds">
			<RowGroup label={label}>
				{collected.map((kind) => (
					<Row
						href={`/sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(kind.stream)}`}
						key={kind.stream}
						label="arrived"
						name={kind.label}
						second={<span className="rr-g-value">{recordsLine(kind.count)}</span>}
					/>
				))}
				{missing.map((gap) => (
					<Row
						key={`missing:${gap.label}`}
						label="missing"
						name={gap.label}
						second={`Not copied. ${gap.message}${gap.retryNote ? ` ${gap.retryNote}` : ""}`}
					/>
				))}
			</RowGroup>
		</div>
	);
}

import { StopCopying } from "./stop-copying.tsx";
import { buttonClass } from "../../../components/button.tsx";

function Body({
	name,
	preview = false,
	connectionId,
	outcome,
	resumeAction,
}: {
	name: string;
	preview?: boolean;
	connectionId: string;
	outcome: FirstSyncOutcome;
	resumeAction: (formData: FormData) => void | Promise<void>;
}): ReactNode {
	switch (outcome.kind) {
		case "worked":
			return (
				<>
					<ArrivedList
						collected={outcome.collected}
						connectionId={connectionId}
					/>
					{outcome.schedule ? (
						<p className="text-muted-foreground">{outcome.schedule}</p>
					) : null}
					<div className="rr-g-buttons">
						<LinkButton link={outcome.primary} primary />
						<LinkButton link={outcome.secondary} primary={false} />
					</div>
				</>
			);
		case "empty":
			return (
				<>
					<p className="text-muted-foreground">{EMPTY_FIRST_SYNC_CHECK}</p>
					<LinkButton link={outcome.retry} primary />
				</>
			);
		case "running":
			return (
				<>
					<p className="text-muted-foreground">
						{outcome.signedIn ? "You're signed in. " : ""}This can take a few
						minutes, or hours for a large account. You can close this page.
						DataConnect keeps going.
					</p>
					<ConnectWorkingMark label="Copying" />
					<div className="rr-g-buttons">
						<LinkButton link={outcome.addAnother} primary={false} />
					</div>
					{outcome.runId ? (
						<StopCopying name={name} preview={preview} runId={outcome.runId} />
					) : null}
				</>
			);
		case "partial":
			return (
				<>
					<ArrivedList
						collected={outcome.collected}
						connectionId={connectionId}
						missing={outcome.missing}
					/>
					<div className="rr-g-buttons">
						{outcome.retry ? (
							<>
								<LinkButton link={outcome.retry} primary />
								<LinkButton link={outcome.primary} primary={false} />
							</>
						) : (
							<LinkButton link={outcome.primary} primary />
						)}
					</div>
					{outcome.technical ? (
						<TechnicalDetailsLink href={outcome.technical.href} />
					) : null}
				</>
			);
		case "needs-you":
			return <LinkButton link={outcome.next} primary />;
		case "failed":
			return (
				<>
					{outcome.reason ? (
						<p className="text-muted-foreground">{outcome.reason}</p>
					) : null}
					<div className="rr-g-buttons">
						<LinkButton link={outcome.retry} primary />
						{outcome.secondary ? (
							<LinkButton link={outcome.secondary} primary={false} />
						) : null}
					</div>
					{outcome.wentWrong ? <WentWrong message={outcome.wentWrong} /> : null}
					{outcome.technical ? (
						<TechnicalDetailsLink href={outcome.technical.href} />
					) : null}
				</>
			);
		case "paused":
			// The same Resume action the Data sources list offers for a paused data source.
			return (
				<>
				<p className="text-muted-foreground">{outcome.kept}</p>
				<div className="rr-g-buttons">
					<form action={resumeAction}>
						<input name="connection_id" type="hidden" value={connectionId} />
						<PendingButton tone="filled"
							type="submit"
						 pendingLabel="Working…">
							Resume
						</PendingButton>
					</form>
					<LinkButton link={outcome.open} primary={false} />
				</div>
				</>
			);
		case "revoked":
			return (
				<>
					<p className="text-muted-foreground">{outcome.note}</p>
					<div className="rr-g-buttons">
						<LinkButton link={outcome.open} primary />
						<LinkButton link={outcome.connectAgain} primary={false} />
					</div>
				</>
			);
	}
}

/** Page 3 body: the outcome as the heading, what arrived, the schedule, at most two buttons. */
export function FirstSyncBody({
	connectionId,
	connectorId,
	icon,
	name,
	outcome,
	resumeAction,
	preview = false,
}: {
	preview?: boolean;
	connectionId: string;
	connectorId: string;
	icon?: ConnectorIconLike | null;
	name: string;
	outcome: FirstSyncOutcome;
	resumeAction: (formData: FormData) => void | Promise<void>;
}) {
	return (
		<div data-testid={`first-sync-${outcome.kind}`}>
			<ConnectTask
				connectorKey={connectorId}
				icon={icon}
				lastCrumb={{
					href: sourceDetailHref({ connection_id: connectionId, connector_id: connectorId, setup_kind: "", status: "" }),
					label: name,
				}}
				name={name}
				title={headlineFor(outcome, name)}
                step={outcome.kind === "running" && outcome.signIn ? "Step 2 of 2: copy your data" : undefined}
			>
				<div className="rr-g-stack">
					<Body
						connectionId={connectionId}
						name={name}
						outcome={outcome}
						preview={preview}
						resumeAction={resumeAction}
					/>
				</div>
			</ConnectTask>
		</div>
	);
}
