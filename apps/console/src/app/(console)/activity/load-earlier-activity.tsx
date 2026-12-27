// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use server";
import {loadActivity} from "./load-activity.ts";
import {activityHistoryItems,removalsNotice} from "./activity-view.tsx";
import {groupAppHistory} from "../history/history-apps.ts";
export async function loadEarlierActivity(params:Record<string,string|undefined>,before:string) {
  const model=await loadActivity({...params,before});const history=model.history;
  return {items:activityHistoryItems({rows:history.mode==="days"?groupAppHistory(history.data,model.apps):[],changes:history.mode==="days"?history.changes:[],looks:history.mode==="days"?history.looks:[],apps:model.apps,sources:model.sources,removals:model.removals,offset:model.offset,language:model.language,zone:model.zone,now:model.now,params,demo:params.demo}),notice:model.removalsTruncated ? removalsNotice : null,next:history.before_day ?? null,firstDay:history.first_day};
}
