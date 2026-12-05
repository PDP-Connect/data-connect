// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const STREAM = "fixture_stream";
const PATH = `/v1/streams/${STREAM}/records`;
const VERSIONS = ["0.1", null, "0.1.0", ["0.1", "0.1"]];

/** Bind each observation to one request and a record unique to its response. */
export async function readVersionObservations(fixture, read) {
  const observations = [];
  for (const [index, version] of VERSIONS.entries()) {
    const record = { id: `version-fixture-${index + 1}`, instance_id: "synthetic-instance", data: { title: "Notebook" } };
    fixture.configure({ kind: "page", version, records: [record] });
    const offset = fixture.requestLog().length;
    // biome-ignore lint/performance/noAwaitInLoops: The same fixture serves each response in sequence.
    const result = await read(STREAM);
    const requests = fixture.requestLog().slice(offset);
    const [request] = requests;
    if (requests.length !== 1 || request?.method !== "GET" || request.path !== PATH) {
      throw new Error(`Version observation ${index + 1} requires exactly one fresh GET to ${PATH}.`);
    }
    observations.push({
      providedVersion: version,
      requestedVersion: request.headers["pdpp-version"] ?? null,
      accepted: result.isError !== true,
      handedOutRecord: result.structuredContent?.data?.data?.some((row) => row.id === record.id) ?? false,
    });
  }
  return observations;
}
