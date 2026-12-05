// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const peoplePath = "/owner/people";
export const managementPath = `${peoplePath}?view=management`;

export function requestPeople(origin: string, path: string, cookie: string, body?: object): Promise<Response> {
  return fetch(new URL(path, origin), {
    headers: {
      Accept: "application/json",
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body), method: "POST" } : {}),
    redirect: "manual",
  });
}
