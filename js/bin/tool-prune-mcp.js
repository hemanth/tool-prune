#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createMcpProxy, serveStdio, serveHttp, PROXY_SERVER_INFO } from '../lib/mcp-proxy.js';

const HELP_TEXT = `tool-prune-mcp v${PROXY_SERVER_INFO.version}
Zero-dependency MCP Pruning Proxy for mcpfs and MCP clients.

Usage:
  tool-prune-mcp --upstream <url-or-stdio> [options]

Options:
  -u, --upstream <spec>   Upstream MCP server (repeatable).
                          Supports Streamable HTTP (https://...) or stdio://command args...
                          Optional alias prefix: github=https://...
  -q, --query <text>      Task query used to prune upstream tools
  -k, --top-k <n|auto>    Number of tools to expose (default: auto)
      --max-tokens <n>    Maximum approximate schema token budget for tools/list
      --engine <name>     Selection engine: turboquant (default) or typesafe
      --allow-retarget    Expose retarget_query({ query, topK }) meta-tool
      --allow-empty       Allow returning 0 tools when query is out-of-domain
      --no-prune-schemas  Keep raw upstream inputSchema without compacting metadata
      --http <port>       Serve over Streamable HTTP instead of stdio (POST /mcp)
      --host <addr>       Bind host for --http mode (default: 127.0.0.1)
  -v, --version           Print version and exit
  -h, --help              Show this help message

Examples:
  # Mount directly via openai/mcpfs over stdio
  mcpfs-fusefs mount stdio:// /tmp/pruned-mcp -- \\
    npx tool-prune-mcp \\
      --query "list open GitHub pull requests and run SQL queries" \\
      --top-k 5 \\
      --upstream https://api.githubcopilot.com/mcp/ \\
      --upstream "stdio://npx -y @modelcontextprotocol/server-postgres postgresql://localhost/mydb"

  # Run as a Streamable HTTP proxy on port 8787
  tool-prune-mcp --http 8787 --query "database analytics" --top-k 5 \\
    --upstream https://server-a.example.com/mcp \\
    --upstream https://server-b.example.com/mcp
`;

export function parseCliArgs(argv) {
  const opts = {
    upstreams: [],
    query: '',
    topK: 'auto',
    maxTokens: null,
    engine: undefined,
    allowRetarget: false,
    allowEmpty: false,
    pruneSchemas: true,
    httpPort: null,
    host: '127.0.0.1',
    help: false,
    version: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option: ${arg}`);
      }
      return argv[++i];
    };

    switch (arg) {
      case '-h':
      case '--help':
        opts.help = true;
        break;
      case '-v':
      case '--version':
        opts.version = true;
        break;
      case '-u':
      case '--upstream':
        opts.upstreams.push(next());
        break;
      case '-q':
      case '--query':
        opts.query = next();
        break;
      case '-k':
      case '--top-k': {
        const val = next();
        if (val === 'auto') {
          opts.topK = 'auto';
        } else {
          const n = Number.parseInt(val, 10);
          if (!Number.isFinite(n) || n <= 0) {
            throw new Error(`Invalid --top-k value: "${val}" (expected positive integer or "auto")`);
          }
          opts.topK = n;
        }
        break;
      }
      case '--max-tokens': {
        const val = next();
        const n = Number.parseInt(val, 10);
        if (!Number.isFinite(n) || n <= 0) {
          throw new Error(`Invalid --max-tokens value: "${val}" (expected positive integer)`);
        }
        opts.maxTokens = n;
        break;
      }
      case '--engine':
        opts.engine = next();
        break;
      case '--allow-retarget':
        opts.allowRetarget = true;
        break;
      case '--allow-empty':
        opts.allowEmpty = true;
        break;
      case '--no-prune-schemas':
        opts.pruneSchemas = false;
        break;
      case '--http': {
        const val = next();
        const port = Number.parseInt(val, 10);
        if (!Number.isFinite(port) || port < 0 || port > 65535) {
          throw new Error(`Invalid --http port: "${val}"`);
        }
        opts.httpPort = port;
        break;
      }
      case '--host':
        opts.host = next();
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`Unknown option: ${arg}`);
        }
        // Positional args treated as upstream specs for ergonomics
        opts.upstreams.push(arg);
        break;
    }
  }

  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${HELP_TEXT}`);
    process.exit(1);
  }

  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }

  if (opts.version) {
    process.stdout.write(`${PROXY_SERVER_INFO.version}\n`);
    process.exit(0);
  }

  if (opts.upstreams.length === 0) {
    process.stderr.write(`Error: At least one --upstream MCP server is required.\n\n${HELP_TEXT}`);
    process.exit(1);
  }

  const proxy = createMcpProxy({
    upstreams: opts.upstreams,
    query: opts.query,
    topK: opts.topK,
    maxTokens: opts.maxTokens,
    engine: opts.engine,
    allowRetarget: opts.allowRetarget,
    allowEmpty: opts.allowEmpty,
    pruneSchemas: opts.pruneSchemas
  });

  if (opts.httpPort !== null) {
    const httpServer = await serveHttp(proxy, {
      port: opts.httpPort,
      host: opts.host
    });
    process.stderr.write(
      `[tool-prune-mcp] Streamable HTTP proxy listening on ${httpServer.url} (${opts.upstreams.length} upstream(s))\n`
    );

    const shutdown = async () => {
      await httpServer.close().catch(() => {});
      await proxy.close().catch(() => {});
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else {
    const stdioServer = serveStdio(proxy);
    const shutdown = async () => {
      await stdioServer.close().catch(() => {});
      await proxy.close().catch(() => {});
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await stdioServer.closed;
    await proxy.close();
  }
}

let isDirectRun = false;
if (process.argv[1]) {
  try {
    isDirectRun = import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    isDirectRun = import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isDirectRun) {
  main().catch((err) => {
    process.stderr.write(`[tool-prune-mcp] Fatal error: ${err?.stack || err?.message || err}\n`);
    process.exit(1);
  });
}
