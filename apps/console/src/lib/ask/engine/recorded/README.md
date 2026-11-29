# Recorded engine output

Raw chunk streams from webgllm 0.3.13 in Chrome (WebGL 2), for the question "Which coffee filters did I buy?" with the console's six MCP tools. Reasoning-only chunks past the first three were dropped to keep the files small. They hold no personal data: the arguments and results come from a fake record server.

- `stock-thinking-call.json`: Liquid LFM3 1.7B QAD Q4_0, thinking on, first turn (a tool call).
- `stock-thinking-answer.json`: the same model, second turn (final text).
- `lira-call.json`: LiraNuna LFM3 1.7B Q4_K_M, thinking off, first turn (a tool call).
