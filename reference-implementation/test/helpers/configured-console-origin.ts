// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Import for its side effect in a test that follows the hosted-MCP handoff to
// the console. The server redirects only to a configured console origin, so
// this plays the launcher that configures one.
process.env.CONSOLE_PUBLIC_URL ||= "http://localhost:3000";
