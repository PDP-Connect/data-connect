// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { invoke } from "@tauri-apps/api/core"
import {
  setConnectorUpdates,
  setIsCheckingUpdates,
  setConnectorUpdateCheckStatus,
  type AppDispatch,
} from "@/state/store"
import type { ConnectorUpdateCheckResult } from "@/types"

interface CheckConnectorUpdatesOptions {
  onError?: (error: unknown) => void
}

export async function checkConnectorUpdates(
  dispatch: AppDispatch,
  options: CheckConnectorUpdatesOptions = {}
) {
  const { onError } = options
  dispatch(setIsCheckingUpdates(true))
  try {
    const result = await invoke<ConnectorUpdateCheckResult>("check_connector_updates")
    if (result.status === "couldNotCheck") {
      dispatch(setConnectorUpdateCheckStatus("couldNotCheck"))
      onError?.(new Error("Couldn't check for updates"))
      return result
    }

    dispatch(setConnectorUpdates(result.updates))
    dispatch(setConnectorUpdateCheckStatus("checked"))
    return result
  } catch (error) {
    dispatch(setConnectorUpdateCheckStatus("couldNotCheck"))
    onError?.(error)
    return { status: "couldNotCheck", reason: "commandFailed" } as const
  } finally {
    dispatch(setIsCheckingUpdates(false))
  }
}
