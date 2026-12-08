// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFile } from "node:child_process";
import { stringifyForJsonl } from "@pdpp/connector-protocol";
import type { EmittedMessage } from "./connector-runtime.ts";

interface ConnectorSubprocessOptions {
	allowFailedDone?: boolean;
	cwd: string;
	entrypoint: string;
	env: NodeJS.ProcessEnv;
	start: {
		scope: { streams: { name: string }[] };
		state: Record<string, unknown>;
		type: "START";
	};
	timeoutMs?: number;
}

/** Runs the connector entry point with a real START message and reads its stdout through exit. */
export function runConnectorProtocolSubprocess(
	options: ConnectorSubprocessOptions,
): Promise<{ code: number; messages: EmittedMessage[] }> {
	return new Promise((resolve, reject) => {
		const child = execFile(
			process.execPath,
			["--import", "tsx", options.entrypoint],
			{
				cwd: options.cwd,
				env: { ...process.env, ...options.env },
				killSignal: "SIGKILL",
				timeout: options.timeoutMs ?? 15_000,
			},
			(error, stdout, stderr) => {
				try {
					const code = error ? error.code : 0;
					if (typeof code !== "number") {
						throw error;
					}
					const messages = parseTerminatedRun(stdout, code, stderr);
					const done = messages.at(-1) as Extract<EmittedMessage, { type: "DONE" }>;
					if (done.status === "failed" && options.allowFailedDone) {
						resolve({ code, messages });
						return;
					}
					if (code !== 0 || done.status === "failed") {
						throw new Error(
							`Connector failed (code ${code}). ${done.error?.message ?? stderr}`,
						);
					}
					resolve({ code, messages });
				} catch (failure) {
					reject(failure);
				}
			},
		);
		child.stdin?.on("error", reject);
		child.stdin?.end(stringifyForJsonl(options.start));
	});
}

const DONE_STATUSES = new Set(["succeeded", "failed"]);

/**
 * Parses connector stdout and requires exactly one legal DONE, as the last message.
 * A DONE without a known status or a whole records_emitted count, a failed DONE
 * without an error message, an error without a boolean retryable, or any message
 * after DONE is refused.
 */
export function parseTerminatedRun(stdout: string, code: number, stderr = ""): EmittedMessage[] {
	const messages = stdout
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => {
			const message = JSON.parse(line) as unknown;
			if (typeof message !== "object" || message === null || typeof (message as { type?: unknown }).type !== "string") {
				throw new Error(`Connector wrote a line that is not a protocol message: ${line}`);
			}
			return message as EmittedMessage;
		});
	const doneIndex = messages.findIndex((message) => message.type === "DONE");
	if (doneIndex === -1) {
		throw new Error(`Connector exited without DONE (code ${code}). ${stderr}`);
	}
	if (doneIndex !== messages.length - 1) {
		throw new Error(`Connector wrote ${messages[doneIndex + 1]?.type} after DONE`);
	}
	const done = messages[doneIndex] as Record<string, unknown>;
	if (typeof done.status !== "string" || !DONE_STATUSES.has(done.status)) {
		throw new Error(`Connector DONE has no legal status: ${JSON.stringify(done.status)}`);
	}
	if (!Number.isSafeInteger(done.records_emitted) || (done.records_emitted as number) < 0) {
		throw new Error(`Connector DONE has no whole records_emitted: ${JSON.stringify(done.records_emitted)}`);
	}
	if (done.status === "failed" && typeof (done.error as { message?: unknown } | undefined)?.message !== "string") {
		throw new Error("Connector failed DONE has no error message");
	}
	if (done.error !== undefined) {
		const error = done.error as { message?: unknown; retryable?: unknown } | null;
		if (typeof error?.message !== "string" || typeof error.retryable !== "boolean") {
			throw new Error("Connector DONE error needs a message and a boolean retryable");
		}
	}
	return messages;
}
