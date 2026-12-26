// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Replay synthetic benchmark requests with the installed engine's tokenizer and template. */
import { readFileSync } from "node:fs";
import { join } from "node:path";

interface Sample {
	phase: string;
	answer?: {
		question: string;
		requests: unknown[];
		turns: { usage: { promptTokens: number } }[];
		details: { completionTokens: number };
		reasoning: string[];
		answerParts: string[];
	};
}

const [modelDir, log] = process.argv.slice(2);
if (!modelDir || !log) throw new Error("Pass a model fixture directory and a benchmark JSONL file.");

// These helpers live inside the pinned webgllm release. The replay checks
// the engine's reported token count on every call, including tool-call turns.
const root = new URL(".", import.meta.resolve("webgllm/package.json"));
const { loadTokenizer } = await import(new URL("src/tokenizer.ts", root).href);
const { planCompletion } = await import(new URL("src/chat-completions.ts", root).href);
const { knownModelMeta } = await import(new URL("src/model-meta.ts", root).href);
const { withSpaceBeforeCalls } = await import(new URL("src/tool-calls.ts", root).href);
const read = (name: string) => readFileSync(join(modelDir, name), "utf8");
const tokenizer = loadTokenizer({
	tokenizerJson: JSON.parse(read("tokenizer.json")),
	tokenizerConfig: JSON.parse(read("tokenizer_config.json")),
	chatTemplate: read("chat_template.jinja"),
});
const count = (s: string) => tokenizer.encode(s, { addSpecialTokens: false }).length;
for (const line of readFileSync(log, "utf8").trim().split("\n")) {
	const { phase, answer } = JSON.parse(line) as Sample;
	if (!answer) continue;
	const prompt = answer.requests.map((request, i) => {
		const model = planCompletion(request).generate;
		// The engine continues a last assistant message instead of opening a new turn.
		const continues = model.continueFinalMessage ?? (model.chat.at(-1)?.role === "assistant" || undefined);
		const template = {
			...model.templateVariables,
			...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
			...(model.thinking === undefined ? {} : { enableThinking: model.thinking }),
			addGenerationPrompt: !continues && model.addGenerationPrompt !== false,
			...(continues ? { continueFinalMessage: continues } : {}),
		};
		// The engine writes earlier tool-only turns this way when the reply cannot think.
		const format = knownModelMeta((request as { model: string }).model)?.toolFormat ?? "lfm3";
		const chat = withSpaceBeforeCalls(model.chat, format, model.thinking === false || model.thinkingBudgetTokens === 0);
		const total = tokenizer.encodeChat(chat, { ...template, tools: model.tools }).length;
		if (total !== answer.turns[i]?.usage.promptTokens) {
			throw new Error(`Token replay disagrees with the engine on step ${i + 1}`);
		}
		const tools = total - tokenizer.encodeChat(chat, template).length;
		const roleTokens = (role: string) => chat.reduce(
			(sum: number, m: { role: string; content: string }) => sum + (m.role === role ? count(m.content) : 0), 0);
		const system = roleTokens("system");
		const results = roleTokens("tool");
		return { total, system, tools, results, historyAndFraming: total - tools - system - results };
	});
	const sum = (parts: string[]) => parts.reduce((n, s) => n + count(s), 0);
	const reasoning = sum(answer.reasoning);
	const text = sum(answer.answerParts);
	const callSyntaxAndControls = answer.details.completionTokens - reasoning - text;
	console.log(JSON.stringify({ phase, question: answer.question, prompt, completion: { reasoning, text, callSyntaxAndControls } }));
}
