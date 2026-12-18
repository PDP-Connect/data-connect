// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { AppReadScope } from "pdpp-reference-implementation/app-history";
import { rethrowControlFlow } from "./control-flow.ts";
import { liveDashboardDataSource } from "./data-source.ts";
import { ResourceServerHttpError } from "./owner-token.ts";
import { listRecentAppRecords } from "./ref-client.ts";
import { personDate } from "../history/day-cut.ts";
import { readPersonDateSettings } from "../history/server-day.ts";
import { resolveReadRecords } from "./resolve-read-records.ts";
import { getRecord, OwnerRecordConnectionEndedError, OwnerRecordHandleUnavailableError } from "./rs-client.ts";

const reader = {
  ...liveDashboardDataSource,
  async getRecord(...args: Parameters<typeof getRecord>) {
    try {
      return await getRecord(...args);
    } catch (error) {
      if (error instanceof ResourceServerHttpError && (error.status === 404 || error.status === 410)) {
        return null;
      }
      // One record whose connection ended or has no address must not take down the whole list of recent reads.
      if (error instanceof OwnerRecordConnectionEndedError || error instanceof OwnerRecordHandleUnavailableError) {
        return null;
      }
      throw error;
    }
  },
};

export async function loadLatestAppRead(scope: AppReadScope) {
  const { latest } = await listRecentAppRecords(scope);
  if (!latest) {
    return null;
  }
  const { count, source_names, records_sample } = latest;
  const { language, zone } = await readPersonDateSettings();
  const now = Date.now();
  const resolved = await resolveReadRecords(records_sample, reader, rethrowControlFlow, date => personDate(date, zone, language, now));
  return { count, sourceNames: source_names, ...resolved, now };
}

export async function loadRecentAppRecords(scope: AppReadScope) {
  const { records_sample } = await listRecentAppRecords(scope);
  const { language, zone } = await readPersonDateSettings();
  const now = Date.now();
  return await resolveReadRecords(records_sample, reader, rethrowControlFlow, date => personDate(date, zone, language, now));
}
