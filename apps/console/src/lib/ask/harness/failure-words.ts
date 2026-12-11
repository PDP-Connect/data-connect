// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const CHAT_ACCESS_ENDED = "Chat’s access ended.";
export const CHAT_SIGN_IN_AGAIN = "Sign in again to keep going.";
export const CHAT_ACCESS_ENDED_NOTICE = `${CHAT_ACCESS_ENDED} ${CHAT_SIGN_IN_AGAIN}`;

export type FailureCode =
	| "could_not_connect"
	| "model_error"
	| "provider_error"
	| "refused"
	| "server_error"
	| "timed_out"
	| "unknown";

const FAILURE_SENTENCES: Record<FailureCode, string> = {
	could_not_connect: "Couldn’t read your records: DataConnect could not be reached.",
	model_error: "Couldn’t read your records: something went wrong.",
	provider_error: "The model provider failed while generating an answer.",
	refused: "Couldn’t read your records: your access ended; sign in again to keep going.",
	server_error: "Couldn’t read your records: the server had a problem.",
	timed_out: "Couldn’t read your records: DataConnect took too long to answer.",
	unknown: "Couldn’t read your records: something went wrong.",
};

export function failureSentence(code: FailureCode): string {
	return FAILURE_SENTENCES[code];
}
