// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi, beforeEach } from "vitest"
import { checkConnectorUpdates } from "./check-connector-updates"
import {
  setConnectorUpdates,
  setConnectorUpdateCheckStatus,
  setIsCheckingUpdates,
} from "../state/store"

const mockInvoke = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

describe("checkConnectorUpdates", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("dispatches loading and updates on success", async () => {
    const dispatch = vi.fn()
    const updates = [
      {
        tier: "supported",
        requiredBindings: ["network"],
        setupModality: null,
        runnable: true,
        unavailableReason: null,
        id: "chatgpt",
        name: "ChatGPT",
        description: "ChatGPT connector",
        company: "OpenAI",
        currentVersion: "1.0.0",
        latestVersion: "1.1.0",
        hasUpdate: true,
        isNew: false,
      },
    ]
    const response = { status: "checked", updates } as const
    mockInvoke.mockResolvedValue(response)

    const result = await checkConnectorUpdates(dispatch)

    expect(result).toEqual({ status: "checked", updates })
    expect(mockInvoke).toHaveBeenCalledWith("check_connector_updates")
    expect(dispatch).toHaveBeenNthCalledWith(1, setIsCheckingUpdates(true))
    expect(dispatch).toHaveBeenNthCalledWith(2, setConnectorUpdates(updates))
    expect(dispatch).toHaveBeenNthCalledWith(3, setConnectorUpdateCheckStatus("checked"))
    expect(dispatch).toHaveBeenNthCalledWith(4, setIsCheckingUpdates(false))
  })

  it("keeps a checked empty catalog as an up-to-date result", async () => {
    const dispatch = vi.fn()
    mockInvoke.mockResolvedValue({ status: "checked", updates: [] })

    const result = await checkConnectorUpdates(dispatch)

    expect(result).toEqual({ status: "checked", updates: [] })
    expect(dispatch).toHaveBeenCalledWith(setConnectorUpdates([]))
    expect(dispatch).toHaveBeenCalledWith(setConnectorUpdateCheckStatus("checked"))
  })

  it("keeps a catalog outage distinct from a checked empty result", async () => {
    const dispatch = vi.fn()
    const onError = vi.fn()
    mockInvoke.mockResolvedValue({
      status: "couldNotCheck",
      reason: "catalogUnavailable",
    })

    const result = await checkConnectorUpdates(dispatch, { onError })

    expect(result).toEqual({
      status: "couldNotCheck",
      reason: "catalogUnavailable",
    })
    expect(onError).toHaveBeenCalledWith(new Error("Couldn't check for updates"))
    expect(dispatch).toHaveBeenNthCalledWith(1, setIsCheckingUpdates(true))
    expect(dispatch).toHaveBeenNthCalledWith(
      2,
      setConnectorUpdateCheckStatus("couldNotCheck")
    )
    expect(dispatch).toHaveBeenNthCalledWith(3, setIsCheckingUpdates(false))
    expect(dispatch).toHaveBeenCalledTimes(3)
    expect(dispatch).not.toHaveBeenCalledWith(setConnectorUpdates([]))
  })
})
