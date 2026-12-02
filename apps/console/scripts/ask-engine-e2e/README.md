# Browser Chat benchmark

Run from the repository root with its dependencies and workspace packages built. Use a new fixture directory that contains only the public model assets. Place LiquidAI’s `LFM3-1.7B-QAD-Q4_0.gguf` in `models/stock/`, with `tokenizer.json`, `tokenizer_config.json` and `chat_template.jinja` from `LiquidAI/LFM3-1.7B`. The browser verifies the weights against the app’s catalog checksum.

```sh
node --import tsx apps/console/scripts/ask-engine-e2e/run.mts \
  --benchmark --headed --models models --model stock/LFM3-1.7B-QAD-Q4_0.gguf > sample.jsonl
node --import tsx apps/console/scripts/ask-engine-e2e/token-counts.mts models/stock sample.jsonl
```

Each invocation opens a fresh Chrome profile, serves the model over loopback HTTPS, and drives the Chat composer against two synthetic orders. The second phase reloads the page on the same origin and keeps the browser’s model and prompt cache. Both phases use the stock model’s settings and seed 42. Floating-point differences and generated tool-call IDs can still change the output. Use `--short-tools` or `--thinking off` for comparisons. Repeat `--question` to replace the two default questions.

Each JSON line contains either setup times (device and cache check, transfer, SHA-256 verification, load), or a question and its result. Model steps include engine-reported first-token time, prefill and decode rates, prompt reuse and completion counts. Tool durations include the real MCP handler and loopback transport. The fixture supplies the records. Inspect the final answer, tool failures and step count alongside timings.

The production Chat thread runs under React’s profiling renderer. Divide streaming commits by completion tokens for UI updates per generated token. The long-task list contains main-thread tasks of at least 50 ms during the question. The setup clock excludes browser startup, bundling and external network latency.

For GPU comparisons, record both cards with `nvidia-smi --query-gpu=timestamp,index,utilization.gpu,memory.used,clocks.sm,pstate --format=csv -l 1`. Use `nvidia-smi pmon -s um -d 1` to identify the card running Chrome. Alternate the configurations across at least five fresh profiles each and report median and range per phase. The JSONL includes synthetic requests so the token-count command can replay them offline. Tool counts include template instructions added by declaring tools. Completion counts separate reasoning and answer text. The remainder covers tool-call serialization, control tokens and re-encoding boundaries.
