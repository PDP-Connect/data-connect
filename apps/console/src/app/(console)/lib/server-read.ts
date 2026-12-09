// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";

export class ServerReadTimeoutError extends Error {
  readonly name = "ServerReadTimeoutError";
}

export async function readServerData<T>(
  read: Promise<T>,
  isUnavailable?: (error: unknown) => boolean,
): Promise<{ available: true; data: T } | { available: false }> {
  try { return { available: true, data: await read }; }
  catch (error) {
    unstable_rethrow(error);
    if (error instanceof Error && ["ReferenceServerUnreachableError", "ServerReadTimeoutError"].includes(error.name)) return { available: false };
    if (isUnavailable?.(error)) {
      return { available: false };
    }
    throw error;
  }
}

/** Secondary linked-record permissions are optional. Never turn a lookup failure into access. */
export async function readLinkedRecordPolicy<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    unstable_rethrow(error);
    return null;
  }
}

export async function optionalServerData<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; }
  catch (error) {
    unstable_rethrow(error);
    if (error instanceof Error && (error.name === "RefNotFoundError" || (error.name === "ResourceServerHttpError" && "status" in error && (error.status === 404 || error.status === 410)))) return null;
    throw error;
  }
}
