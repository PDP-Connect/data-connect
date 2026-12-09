// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The fewest characters a new password may have. The server enforces it; every page that asks for a new password says it. */
export const NEW_PASSWORD_MIN_LENGTH = 15;

/** What every new-password box says under it, before anyone types. */
export const NEW_PASSWORD_HINT = `At least ${NEW_PASSWORD_MIN_LENGTH} characters.`;

/** What a person is told when the password they sent is too short. Pages and server answers use this one sentence. */
export const NEW_PASSWORD_TOO_SHORT = `Use a password with at least ${NEW_PASSWORD_MIN_LENGTH} characters.`;
