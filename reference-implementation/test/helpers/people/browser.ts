// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { CLIENT_ADDRESSES_HEADER } from "../../../server/request-locality.ts";

/** A browser at one outside address that keeps the cookies the server sets, as a visitor behind the console is. */
export class Browser {
	readonly cookies: Map<string, string>;
	readonly #asUrl: string;
	readonly #address: string;

	constructor(asUrl: string, address: string, cookies: Iterable<readonly [string, string]> = []) {
		this.#asUrl = asUrl;
		this.#address = address;
		this.cookies = new Map(cookies);
	}

	/** The mark a browser keeps after a sign-in, by cookie name. */
	get marks(): [string, string][] {
		return [...this.cookies].filter(([name]) => name.startsWith("pdpp_known_browser_"));
	}

	forgetMarks(): void {
		for (const [name] of this.marks) this.cookies.delete(name);
	}

	async send(path: string, json?: Record<string, unknown>) {
		const response = await fetch(`${this.#asUrl}${path}`, {
			...(json === undefined ? {} : { body: JSON.stringify(json), method: "POST" }),
			headers: {
				Accept: "application/json",
				...(json === undefined ? {} : { "Content-Type": "application/json" }),
				Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
				[CLIENT_ADDRESSES_HEADER]: this.#address,
			},
			redirect: "manual",
		});
		for (const cookie of response.headers.getSetCookie()) {
			const [, name = "", value = ""] = /^([^=]+)=([^;]*)/.exec(cookie) ?? [];
			if (value) this.cookies.set(name, value);
			else this.cookies.delete(name);
		}
		const text = await response.text();
		return {
			body: (text.startsWith("{") ? JSON.parse(text) : null) as Record<string, unknown> | null,
			retryAfter: response.headers.get("retry-after"),
			status: response.status,
		};
	}

	/** 302 when signed in, 401 for a wrong password, 429 when the password was not checked. */
	async signIn(signInName: string, password: string): Promise<number> {
		return (await this.send("/owner/login", { password, signInName })).status;
	}
}
