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
					const messages = stdout
						.split("\n")
						.filter((line) => line.trim())
						.map((line) => JSON.parse(line) as EmittedMessage);
					const done = messages.findLast((message) => message.type === "DONE");
					if (!done) {
						throw new Error(
							`Connector exited without DONE (code ${code}). ${stderr}`,
						);
					}
					if (done.status === "failed" && options.allowFailedDone) {
						resolve({ code, messages });
						return;
					}
					if (error || done.status === "failed") {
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
