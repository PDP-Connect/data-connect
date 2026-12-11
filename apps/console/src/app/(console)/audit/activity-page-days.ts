// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { historyDayCount } from "../history/day-cut.ts";
import { practiceEnabled } from "../history/practice.ts";

/**
 * How many days one page of Activity holds. The server pages by day (`days` and `before`), so the
 * first page is the most recent day and "Earlier" asks for the next one. An app filter is applied
 * after the page arrives, so it takes a week at a time instead of a day that may hold none of the
 * app's reads. A person's own `days` and a practice scene keep what they had.
 */
export function activityPageDays(params: Record<string,string | undefined>): number {
  return params.days || practiceEnabled(params.demo) ? historyDayCount(params.days) : params.app ? 7 : 1;
}
