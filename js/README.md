# tool-prune

Calibrated tool selection and schema pruning for AI agents. Zero-dependency offline TurboQuant, on-device WebGPU/WASM engines, or TypeSafe System One.

```bash
npm install tool-prune

# Optional: TypeSafe API key for cloud reasoning
export TYPESAFE_API_KEY="apikey_..."
```

## Quick start

```js
import prune from 'tool-prune';

const tools = {
  readFile: 'Read raw text from local filesystem path',
  runQuery: 'Execute SQL queries against database',
  webSearch: 'Search public web for documentation or articles'
};

const match = await prune('what tables exist in the db?', tools);
console.log(match.tool);       // 'runQuery'
console.log(match.confidence); // 0.815
console.log(match.engine);     // 'turboquant'
```

`prune()` runs offline via 4-bit PolarQuant + 1024-bit QJL TurboQuant (`0.11 ms`, 99.0% BFCL v3 Top-1 and 99.0% 100-Tool Top-5 recall across all `N = 200` `BFCL_v3_multiple` queries) by default, or routes to TypeSafe System One when `TYPESAFE_API_KEY` is set. Accepts plain dicts, MCP `inputSchema`, Anthropic `input_schema`, and OpenAI `{ type: 'function', function }` tool arrays.

## Schema pruning for LLMs

```js
const router = prune(mcpTools);

// Conformal auto-selection (or pass { k: 5 }):
const topTools = await router.filter(userPrompt, { allowEmpty: true });

const response = await llm.chat({
  tools: topTools,
  messages: [{ role: 'user', content: userPrompt }]
});
```

Cuts prompt schema tokens by up to 98% while preserving your exact SDK tool objects.

## Fast-path direct dispatch

```js
const result = await router.dispatch('read ./package.json', {
  readFile: (query) => fs.readFileSync('package.json', 'utf8'),
  runQuery: (query) => db.query(query),
  fallback: (query, match) => callLLM(query, match.autoTools)
});
```

## MCP Pruning Proxy (`tool-prune-mcp`) *(Experimental)*

> **Experimental:** `tool-prune-mcp` and `openai/mcpfs` mounting support are experimental.

![mcpfs + tool-prune-mcp](../examples/mcpfs/mcpfs-explainer.gif)

Put `tool-prune-mcp` in front of one or more Streamable HTTP or `stdio://` MCP servers to expose only the calibrated top-K pruned tools (with compacted schemas) to [`openai/mcpfs`](https://github.com/openai/mcpfs) or any MCP client while transparently proxying `tools/call`, `resources/*`, and `prompts/*`:

```bash
# Direct stdio mount with openai/mcpfs
mcpfs-fusefs mount stdio:// /tmp/pruned-mcp -- \
  npx tool-prune-mcp \
    --query "inspect GitHub pull requests and run SQL queries" \
    --top-k 5 \
    --max-tokens 1500 \
    --allow-retarget \
    --upstream https://api.githubcopilot.com/mcp/ \
    --upstream "stdio://npx -y @modelcontextprotocol/server-postgres postgresql://localhost/mydb"

# Optional Streamable HTTP mode (POST /mcp, GET /health)
npx tool-prune-mcp --http 8787 --query "database analytics" --top-k 5 \
  --upstream https://server-a.example.com/mcp
```

Programmatic usage:

```js
import { createMcpProxy, serveStdio, serveHttp } from 'tool-prune';

const proxy = createMcpProxy({
  upstreams: ['https://server-a.example.com/mcp', 'stdio://node local-mcp.js'],
  query: 'list open pull requests',
  topK: 5,
  maxTokens: 1500,
  allowRetarget: true
});

await serveHttp(proxy, { port: 8787 });
// or: serveStdio(proxy);
```

## Pluggable engines

```js
const localMatch = await prune(query, tools, { engine: 'turboquant' });
const cloudMatch = await prune(query, tools, { engine: 'typesafe', apiKey: '...' });
const onDevice   = await prune(query, tools, { engine: decisionEngine });
```

- **turboquant**: 100% offline, zero network, zero dependencies (`0.18 ms` per 100-tool query). Pass `engine: 'turboquant-wasm'` to opt into `turboquant-search` WASM if installed.
- **custom engine**: Any object with `choice({ state, question, options })` (such as `webml-kit`) or function `(query, criteria) => candidates`.
- **typesafe**: Cloud System One reasoning (Jev) with calibrated probabilities.

## Demo

```bash
npm run demo
```

## License

MIT © [Hemanth.HM](https://h3manth.com)
