// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: ".",
	testMatch: "**/*.spec.ts",
	// The journeys run through verify-journeys.mjs, on an app with the local registry (see journeys.spec.ts). Any other run
	// must not even load them: a file is loaded before --grep-invert leaves out its tests.
	testIgnore: process.env.E2E_WORLD_DIR ? [] : ["**/journeys.spec.ts"],
	// A fresh dev console compiles owner routes on the first request.
	timeout: 120_000,
	fullyParallel: false,
	workers: 1,
	outputDir: "test-results",
	reporter: "list",
	use: {
		baseURL: process.env.E2E_BASE_URL ?? "http://127.0.0.1:1421",
		trace: "retain-on-failure",
		screenshot: "only-on-failure",
		launchOptions: { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH },
	},
});
