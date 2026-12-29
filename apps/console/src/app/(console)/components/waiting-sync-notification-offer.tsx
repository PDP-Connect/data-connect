// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
	getWebPushConfig,
	listWebPushSubscriptions,
} from "../lib/ref-client.ts";
import { WebPushSettings } from "./web-push-settings.tsx";

export async function WaitingSyncNotificationOffer() {
	// An optional offer can never keep Needs you from rendering.
	const [config, devices] = await Promise.all([
		getWebPushConfig().catch(() => null),
		listWebPushSubscriptions().catch(() => null),
	]);
	return config?.enabled && devices ? (
		<WebPushSettings config={config} subscriptions={devices.data} offerOnWait />
	) : null;
}
