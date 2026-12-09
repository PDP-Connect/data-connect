// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { connectQuestions, type QuestionSource } from "../../(console)/connect/questions.ts";
import { readPersonDateSettings } from "../../(console)/history/server-day.ts";
import { rethrowControlFlow } from "../../(console)/lib/control-flow.ts";
import { refFetch } from "../../(console)/lib/ref-client.ts";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const clientId = new URL(request.url).searchParams.get("client");
  const headers = { "cache-control": "no-store" };
  if (!clientId) return Response.json({ questions: [] }, { status: 400, headers });
  try {
    const { language, zone } = await readPersonDateSettings();
    const { data } = await refFetch("/_ref/app-access/connect-questions", {
      client_id: clientId,
      language,
      time_zone: zone,
    }) as { data: QuestionSource[] };
    return Response.json({ questions: connectQuestions(data) }, { headers });
  } catch (error) {
    rethrowControlFlow(error);
    return Response.json({ questions: [] }, { status: 503, headers });
  }
}
