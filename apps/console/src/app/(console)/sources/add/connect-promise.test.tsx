// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { signInCopy } from "./connect-copy.ts";
import {
	FileConnectBody,
	KeyConnectBody,
	SignInConnectBody,
} from "./connect-bodies.tsx";

Object.assign(globalThis, { React });

const service = {
	accounts: [],
	connectorKey: "steam",
	icon: null,
	name: "Steam",
	tier: null,
};

function withHost<T>(host: "desktop" | "server", render: () => T): T {
	const before = process.env.PDPP_MANAGED_DESKTOP_HOST;
	if (host === "desktop") process.env.PDPP_MANAGED_DESKTOP_HOST = "1";
	else delete process.env.PDPP_MANAGED_DESKTOP_HOST;
	try {
		return render();
	} finally {
		if (before === undefined) delete process.env.PDPP_MANAGED_DESKTOP_HOST;
		else process.env.PDPP_MANAGED_DESKTOP_HOST = before;
	}
}

const bodies = {
	key: () => (
		<KeyConnectBody
			action={() => undefined}
			blockers={[]}
			credentialKind="api_key"
			fields={[{ autocomplete: null, label: "API key", name: "secret", placeholder: null, required: true, secret: true, type: "password" }]}
			helpUrl="https://example.com/key"
			keyIsOptional={false}
			mode="new"
			service={service}
			storageReady
		/>
	),
	signIn: () => (
		<SignInConnectBody canConnect capture={null} service={service} />
	),
	file: () => (
		<FileConnectBody
			form={<span />}
			instructions={{ links: [], steps: [] }}
			service={service}
		/>
	),
};

for (const [kind, body] of Object.entries(bodies)) {
	test(`the ${kind} page says the copy lives on this computer on the desktop app`, () => {
		const html = withHost("desktop", () => renderToStaticMarkup(body()));
		assert.match(html, /This saves your Steam data on this computer\./);
		assert.doesNotMatch(html, /on your server/);
	});
	test(`the ${kind} page says the copy lives on the server when self-hosted`, () => {
		const html = withHost("server", () => renderToStaticMarkup(body()));
		assert.match(html, /This saves your Steam data on your server\./);
		assert.doesNotMatch(html, /on this computer/);
	});
}

test("the field notes use the same runtime words as the top line, on the desktop app", () => {
	const html = withHost("desktop", () => renderToStaticMarkup(bodies.key()));
	assert.match(
		html,
		/Your key is stored encrypted on this computer\. It is sent only to Steam\./,
	);
	assert.doesNotMatch(html, /computer that runs DataConnect/);
	assert.equal(
		signInCopy.storage("Steam", "desktop"),
		"DataConnect saves your password encrypted on the computer running DataConnect so it can sign in to Steam again.",
	);
});

test("the field notes use the same runtime words as the top line, when self-hosted", () => {
	const html = withHost("server", () => renderToStaticMarkup(bodies.key()));
	assert.match(
		html,
		/Your key is stored encrypted on your server\. It is sent only to Steam\./,
	);
	assert.equal(
		signInCopy.storage("Steam", "server"),
		"DataConnect saves your password encrypted on your server so it can sign in to Steam again.",
	);
});

test("a key page whose server cannot store keys shows no setting names in the main text", () => {
	const html = renderToStaticMarkup(
		<KeyConnectBody
			action={() => undefined}
			blockers={[{ key: "PDPP_CREDENTIAL_ENCRYPTION_KEY" }]}
			credentialKind="api_key"
			fields={[{ autocomplete: null, label: "API key", name: "secret", placeholder: null, required: true, secret: true, type: "password" }]}
			helpUrl={null}
			keyIsOptional={false}
			mode="new"
			service={service}
			storageReady={false}
		/>,
	);
	const [main = "", fold = ""] = html.split("<details");
	assert.match(main, /This server is not set up to store sign-in keys yet\./);
	assert.doesNotMatch(main, /PDPP_CREDENTIAL_ENCRYPTION_KEY/);
	assert.match(fold, /PDPP_CREDENTIAL_ENCRYPTION_KEY/);
});

test("the removal box is on the add page, not on the page for a new key", () => {
	const addedService = {
		...service,
		definition: { connectorId: "steam", origin: "added_on_server", removal: "in_use", revision: "r1" } as const,
	};
	const render = (mode: "new" | "replace") =>
		renderToStaticMarkup(
			<KeyConnectBody
				action={() => undefined}
				blockers={[]}
				connectionId={mode === "replace" ? "conn-1" : undefined}
				credentialKind="api_key"
				fields={[{ autocomplete: null, label: "API key", name: "secret", placeholder: null, required: true, secret: true, type: "password" }]}
				helpUrl="https://example.com/key"
				keyIsOptional={false}
				mode={mode}
				service={addedService}
				storageReady
			/>,
		);
	const add = render("new");
	assert.match(add, /A data source uses this\. Remove that data source first\./);
	assert.match(add, /Remove from this list/);
	const replace = render("replace");
	assert.doesNotMatch(replace, /A data source uses this\. Remove that data source first\./);
	assert.doesNotMatch(replace, /Remove from this list/);
});

test("a page that adds a source says what the source does not copy at first, and how to turn it on", () => {
	const props = { canConnect: true, capture: null, service: { ...service, offAtFirst: ["tool calls"] } };
	const adding = renderToStaticMarkup(<SignInConnectBody {...props} />);
	assert.match(adding, /At first, this does not copy tool calls\. You can turn that on under “What to keep”/);
	assert.doesNotMatch(renderToStaticMarkup(<SignInConnectBody {...props} repairConnectionId="cin_1" />), /At first/);
	assert.doesNotMatch(renderToStaticMarkup(bodies.signIn()), /At first/);
});
