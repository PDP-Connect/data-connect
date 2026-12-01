"use server"

import { setTodayKindVisible } from "../../../lib/show-on-today.ts"

export async function saveTodayKindVisibility(connectionId: string, stream: string, show: boolean): Promise<{ ok: true } | { ok: false }> {
  try {
    await setTodayKindVisible(connectionId, stream, show)
    return { ok: true }
  } catch {
    return { ok: false }
  }
}
