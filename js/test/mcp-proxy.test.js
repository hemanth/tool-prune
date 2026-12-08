import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  McpPruningProxy,
  createMcpProxy,
  serveHttp,
  pruneToolSchema,
  estimateTokens,
  parseUpstreamSpec
} from '../index.js';
import { parseCliArgs } from '../bin/tool-prune-mcp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, '../bin/tool-prune-mcp.js');

/**
 * Build a realistic mock Streamable HTTP MCP server for E2E testing.
 */
async function startMockHttpMcpServer({
  name,
  tools = [],
  resources = [],
  prompts = [],
  useSse = false,
  sessionId = null,
  disablePrompts = false
}) {
  const calls = [];
  const seenSessionIds = [];

  const server = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

    if (req.headers['mcp-session-id']) {
      seenSessionIds.push(req.headers['mcp-session-id']);
    }

    if (body.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }

    let rpcResponse;
    switch (body.method) {
      case 'initialize':
        rpcResponse = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name, version: '1.0.0' }
          }
        };
        break;
      case 'tools/list':
        rpcResponse = { jsonrpc: '2.0', id: body.id, result: { tools } };
        break;
      case 'tools/call':
        calls.push({ server: name, name: body.params?.name, arguments: body.params?.arguments });
        rpcResponse = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  handledBy: name,
                  tool: body.params?.name,
                  args: body.params?.arguments || {}
                })
              }
            ]
          }
        };
        break;
      case 'resources/list':
        rpcResponse = { jsonrpc: '2.0', id: body.id, result: { resources } };
        break;
      case 'resources/read': {
        const found = resources.find(r => r.uri === body.params?.uri);
        rpcResponse = found
          ? {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                contents: [{ uri: found.uri, mimeType: 'text/plain', text: `content:${name}:${found.uri}` }]
              }
            }
          : { jsonrpc: '2.0', id: body.id, error: { code: -32002, message: 'Not found' } };
        break;
      }
      case 'prompts/list':
        rpcResponse = disablePrompts
          ? { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } }
          : { jsonrpc: '2.0', id: body.id, result: { prompts } };
        break;
      case 'prompts/get':
        rpcResponse = {
          jsonrpc: '2.0',
          id: body.id,
          result: {
            description: `Prompt from ${name}`,
            messages: [
              { role: 'user', content: { type: 'text', text: `${name}:${body.params?.name}:${JSON.stringify(body.params?.arguments || {})}` } }
            ]
          }
        };
        break;
      default:
        rpcResponse = {
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: `Method not found: ${body.method}` }
        };
    }

    const headers = {};
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    if (useSse) {
      headers['Content-Type'] = 'text/event-stream';
      res.writeHead(200, headers);
      res.end(`event: message\ndata: ${JSON.stringify(rpcResponse)}\n\n`);
    } else {
      headers['Content-Type'] = 'application/json';
      res.writeHead(200, headers);
      res.end(JSON.stringify(rpcResponse));
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}/mcp`,
    calls,
    seenSessionIds,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function makeBloatedTool(name, description, props = {}) {
  const properties = {};
  for (const [k, desc] of Object.entries(props)) {
    properties[k] = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: `Field ${k}`,
      type: 'string',
      description: `${desc} `.repeat(12).trim(),
      examples: [`example_${k}_1`, `example_${k}_2`, `example_${k}_3`],
      $comment: 'Internal verbose documentation metadata that bloats LLM context windows'
    };
  }
  return {
    name,
    description: `${description} ${'Extended operational guidance and verbose notes. '.repeat(8)}`.trim(),
    inputSchema: {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $id: `https://example.com/schemas/${name}.json`,
      $comment: 'Generated schema metadata',
      title: `${name}Input`,
      type: 'object',
      additionalProperties: true,
      properties,
      required: Object.keys(props).slice(0, 1)
    }
  };
}

function buildCatalogA() {
  return [
    makeBloatedTool('sql_execute_query', 'Execute read-only SQL SELECT queries against the PostgreSQL database', { sql: 'SQL query string to run', database: 'Target database name' }),
    makeBloatedTool('sql_list_tables', 'List all tables and schemas in the PostgreSQL database', { schema: 'Database schema name like public' }),
    makeBloatedTool('sql_describe_table', 'Inspect columns, types, and indexes for a PostgreSQL table', { table: 'Table name to describe' }),
    makeBloatedTool('sql_explain_plan', 'Run EXPLAIN ANALYZE on a PostgreSQL query for performance tuning', { sql: 'SQL query to analyze' }),
    makeBloatedTool('billing_create_invoice', 'Create a new customer billing invoice in Stripe', { customerId: 'Stripe customer ID', amount: 'Amount in cents' }),
    makeBloatedTool('billing_refund_charge', 'Refund a completed credit card payment charge', { chargeId: 'Stripe charge ID' }),
    makeBloatedTool('billing_list_subscriptions', 'List active recurring billing subscriptions', { customerId: 'Stripe customer ID' }),
    makeBloatedTool('email_send_campaign', 'Send bulk marketing newsletter email campaign', { templateId: 'Email template identifier', listId: 'Subscriber list' }),
    makeBloatedTool('email_check_bounce_rate', 'Check SMTP email bounce and deliverability metrics', { campaignId: 'Campaign identifier' }),
    makeBloatedTool('calendar_book_meeting', 'Schedule a Google Calendar meeting with attendees', { title: 'Meeting title', startTime: 'ISO timestamp' }),
    makeBloatedTool('calendar_list_events', 'List upcoming calendar appointments for a user', { date: 'YYYY-MM-DD date' }),
    makeBloatedTool('slack_post_message', 'Post a chat message to a Slack channel', { channel: 'Slack channel ID', text: 'Message text' }),
    makeBloatedTool('slack_search_threads', 'Search historical Slack chat messages and threads', { query: 'Search keywords' }),
    makeBloatedTool('health_check', 'Check database server health and latency', { region: 'Deployment region' })
  ];
}

function buildCatalogB() {
  return [
    makeBloatedTool('github_list_pull_requests', 'List open or merged GitHub pull requests in a repository', { repo: 'owner/repo slug', state: 'open or closed' }),
    makeBloatedTool('github_get_pr_diff', 'Fetch the unified code diff and changed files for a GitHub pull request', { repo: 'owner/repo slug', pullNumber: 'PR number' }),
    makeBloatedTool('github_create_issue', 'Create a new bug report or feature issue on GitHub', { repo: 'owner/repo slug', title: 'Issue title' }),
    makeBloatedTool('github_merge_pull_request', 'Merge an approved GitHub pull request into main branch', { repo: 'owner/repo slug', pullNumber: 'PR number' }),
    makeBloatedTool('github_list_branches', 'List git branches and latest commits in a GitHub repository', { repo: 'owner/repo slug' }),
    makeBloatedTool('k8s_list_pods', 'List running Kubernetes pods in a cluster namespace', { namespace: 'Kubernetes namespace' }),
    makeBloatedTool('k8s_get_pod_logs', 'Fetch container stdout logs from a Kubernetes pod', { pod: 'Pod name', namespace: 'Kubernetes namespace' }),
    makeBloatedTool('k8s_restart_deployment', 'Trigger a rolling restart of a Kubernetes deployment', { deployment: 'Deployment name' }),
    makeBloatedTool('s3_upload_object', 'Upload a binary file or artifact to an AWS S3 bucket', { bucket: 'S3 bucket name', key: 'Object key' }),
    makeBloatedTool('s3_list_objects', 'List files stored in an AWS S3 bucket prefix', { bucket: 'S3 bucket name', prefix: 'Key prefix' }),
    makeBloatedTool('dns_update_record', 'Update a Cloudflare DNS A or CNAME record', { zone: 'Domain zone', record: 'DNS record name' }),
    makeBloatedTool('weather_get_forecast', 'Get 7-day weather forecast and temperature for a city', { city: 'City name' }),
    makeBloatedTool('translate_document', 'Translate markdown or plain text into another language', { text: 'Source text', targetLang: 'ISO language code' }),
    makeBloatedTool('health_check', 'Check GitHub API gateway health status', { endpoint: 'Gateway endpoint' })
  ];
}

test('pruneToolSchema removes bloated metadata while preserving schema validity', () => {
  const raw = makeBloatedTool('sql_execute_query', 'Execute SQL queries on Postgres', {
    sql: 'The SQL statement to execute'
  });
  const pruned = pruneToolSchema(raw);

  assert.equal(pruned.name, 'sql_execute_query');
  assert.ok(pruned.description.length <= 220);
  assert.equal(pruned.inputSchema.$schema, undefined);
  assert.equal(pruned.inputSchema.$id, undefined);
  assert.equal(pruned.inputSchema.$comment, undefined);
  assert.equal(pruned.inputSchema.additionalProperties, undefined);
  assert.equal(pruned.inputSchema.properties.sql.examples, undefined);
  assert.equal(pruned.inputSchema.properties.sql.type, 'string');
  assert.deepEqual(pruned.inputSchema.required, ['sql']);
  assert.ok(pruned.inputSchema.properties.sql.description.length <= 100);

  const rawTokens = estimateTokens(raw);
  const prunedTokens = estimateTokens(pruned);
  assert.ok(prunedTokens < rawTokens * 0.5, `Expected >50% token reduction, got ${prunedTokens} vs ${rawTokens}`);
  // Original tool must remain untouched
  assert.ok(raw.inputSchema.$schema);
});

test('parseUpstreamSpec and parseCliArgs handle HTTP, stdio, aliases, and options', () => {
  const httpSpec = parseUpstreamSpec('github=https://api.githubcopilot.com/mcp/');
  assert.equal(httpSpec.type, 'http');
  assert.equal(httpSpec.name, 'github');
  assert.equal(httpSpec.url, 'https://api.githubcopilot.com/mcp/');

  const stdioSpec = parseUpstreamSpec('pg=stdio://npx -y @mcp/postgres "postgresql://localhost/my db"');
  assert.equal(stdioSpec.type, 'stdio');
  assert.equal(stdioSpec.name, 'pg');
  assert.equal(stdioSpec.command, 'npx');
  assert.deepEqual(stdioSpec.args, ['-y', '@mcp/postgres', 'postgresql://localhost/my db']);

  const cli = parseCliArgs([
    '--query', 'list pull requests',
    '--top-k', '4',
    '--max-tokens', '900',
    '--allow-retarget',
    '--http', '8787',
    '--upstream', 'https://a.example/mcp',
    '-u', 'stdio://node server.js'
  ]);
  assert.equal(cli.query, 'list pull requests');
  assert.equal(cli.topK, 4);
  assert.equal(cli.maxTokens, 900);
  assert.equal(cli.allowRetarget, true);
  assert.equal(cli.httpPort, 8787);
  assert.deepEqual(cli.upstreams, ['https://a.example/mcp', 'stdio://node server.js']);
});

test('E2E: prunes 28+ tools across 2 HTTP upstreams to top-K, shrinks schemas, and routes tools/call, resources, prompts', async () => {
  const catalogA = buildCatalogA();
  const catalogB = buildCatalogB();
  assert.ok(catalogA.length + catalogB.length >= 25);

  const serverA = await startMockHttpMcpServer({
    name: 'db-suite',
    tools: catalogA,
    resources: [{ uri: 'postgres://prod/schema', name: 'Prod Schema', mimeType: 'text/plain' }],
    prompts: [{ name: 'sql_audit', description: 'Audit slow SQL queries' }],
    sessionId: 'sess-a-123'
  });

  const serverB = await startMockHttpMcpServer({
    name: 'dev-suite',
    tools: catalogB,
    resources: [{ uri: 'github://openai/mcpfs/README.md', name: 'README', mimeType: 'text/markdown' }],
    useSse: true,
    disablePrompts: true
  });

  const proxy = createMcpProxy({
    upstreams: [
      `db=${serverA.url}`,
      `dev=${serverB.url}`
    ],
    query: 'list PostgreSQL database tables and execute a SQL SELECT query',
    topK: 5
  });

  try {
    const initRes = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    });
    assert.equal(initRes.result.serverInfo.name, 'tool-prune-mcp');

    const listRes = await proxy.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const exposedTools = listRes.result.tools;
    assert.equal(exposedTools.length, 5, 'Should prune 28 upstream tools down to top-5');

    const exposedNames = exposedTools.map(t => t.name);
    assert.ok(
      exposedNames.includes('sql_execute_query') && exposedNames.includes('sql_list_tables'),
      `Expected SQL tools in top-5, got: ${exposedNames.join(', ')}`
    );

    // Verify massive token/schema reduction
    const stats = await proxy.getStats();
    assert.equal(stats.totalUpstreamTools, 28);
    assert.equal(stats.exposedToolCount, 5);
    assert.ok(stats.tokenReductionPct > 85, `Expected >85% token reduction, got ${stats.tokenReductionPct}%`);

    // Verify session ID was propagated to serverA
    assert.ok(serverA.seenSessionIds.includes('sess-a-123'));

    // Verify tools/call routes to serverA (db-suite)
    const callSql = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'sql_execute_query', arguments: { sql: 'SELECT 1' } }
    });
    const sqlPayload = JSON.parse(callSql.result.content[0].text);
    assert.equal(sqlPayload.handledBy, 'db-suite');
    assert.equal(sqlPayload.tool, 'sql_execute_query');
    assert.deepEqual(sqlPayload.args, { sql: 'SELECT 1' });

    // Verify tools/call routes to serverB (dev-suite) even for tools outside top-5 or colliding names
    const callGh = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'github_list_pull_requests', arguments: { repo: 'openai/mcpfs' } }
    });
    const ghPayload = JSON.parse(callGh.result.content[0].text);
    assert.equal(ghPayload.handledBy, 'dev-suite');
    assert.equal(ghPayload.tool, 'github_list_pull_requests');

    // Verify colliding tool name `health_check` was disambiguated and forwarded with original name
    const callColliding = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'dev__health_check', arguments: { endpoint: 'api' } }
    });
    const collidingPayload = JSON.parse(callColliding.result.content[0].text);
    assert.equal(collidingPayload.handledBy, 'dev-suite');
    assert.equal(collidingPayload.tool, 'health_check');

    // Verify resources/list and resources/read proxy to owning upstream
    const resList = await proxy.handleJsonRpc({ jsonrpc: '2.0', id: 6, method: 'resources/list', params: {} });
    assert.equal(resList.result.resources.length, 2);

    const resRead = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 7,
      method: 'resources/read',
      params: { uri: 'github://openai/mcpfs/README.md' }
    });
    assert.equal(resRead.result.contents[0].text, 'content:dev-suite:github://openai/mcpfs/README.md');

    // Verify prompts/list gracefully tolerates serverB returning -32601
    const promptList = await proxy.handleJsonRpc({ jsonrpc: '2.0', id: 8, method: 'prompts/list', params: {} });
    assert.equal(promptList.result.prompts.length, 1);
    assert.equal(promptList.result.prompts[0].name, 'sql_audit');

    const promptGet = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 9,
      method: 'prompts/get',
      params: { name: 'sql_audit', arguments: { table: 'orders' } }
    });
    assert.ok(promptGet.result.messages[0].content.text.includes('db-suite:sql_audit'));
  } finally {
    await proxy.close();
    await serverA.close();
    await serverB.close();
  }
});

test('E2E: maxTokens budget and retarget_query meta-tool dynamically refocus tools/list', async () => {
  const serverA = await startMockHttpMcpServer({ name: 'db', tools: buildCatalogA() });
  const serverB = await startMockHttpMcpServer({ name: 'gh', tools: buildCatalogB() });
  const notifications = [];

  const proxy = createMcpProxy({
    upstreams: [serverA.url, serverB.url],
    query: 'run SQL query on Postgres',
    topK: 5,
    maxTokens: 350,
    allowRetarget: true,
    onNotification: (n) => notifications.push(n)
  });

  try {
    const initial = await proxy.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const initialTools = initial.result.tools;
    const regularTools = initialTools.filter(t => t.name !== 'retarget_query');
    const regularTokens = regularTools.reduce((sum, t) => sum + estimateTokens(t), 0);

    assert.ok(initialTools.some(t => t.name === 'retarget_query'), 'retarget_query meta-tool must be exposed');
    assert.ok(regularTools.length >= 1 && regularTools.length <= 5);
    assert.ok(regularTokens <= 350, `Expected <= 350 tokens, got ${regularTokens}`);

    // Retarget to GitHub PR workflow
    const retargetRes = await proxy.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'retarget_query',
        arguments: { query: 'inspect GitHub pull requests and get PR diff', topK: 3, maxTokens: 2000 }
      }
    });
    const summary = JSON.parse(retargetRes.result.content[0].text);
    assert.equal(summary.totalUpstreamTools, 28);
    assert.equal(summary.exposedTools.length, 3);
    assert.ok(
      summary.exposedTools.some(t => t.name.startsWith('github_')),
      `Expected GitHub tools after retarget, got: ${summary.exposedTools.map(t => t.name).join(', ')}`
    );
    assert.ok(
      notifications.some(n => n.method === 'notifications/tools/list_changed'),
      'Expected notifications/tools/list_changed after retarget_query'
    );

    const after = await proxy.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const afterNames = after.result.tools.map(t => t.name);
    assert.ok(afterNames.includes('github_list_pull_requests') || afterNames.includes('github_get_pr_diff'));
  } finally {
    await proxy.close();
    await serverA.close();
    await serverB.close();
  }
});

test('E2E: Streamable HTTP server (serveHttp) handles POST /mcp, notifications, and GET /health', async () => {
  const upstream = await startMockHttpMcpServer({
    name: 'combined',
    tools: [...buildCatalogA(), ...buildCatalogB()]
  });

  const proxy = createMcpProxy({
    upstreams: [upstream.url],
    query: 'list Kubernetes pods and get container logs',
    topK: 3
  });

  const httpProxy = await serveHttp(proxy, { port: 0, host: '127.0.0.1' });

  try {
    // Health endpoint
    const healthRes = await fetch(`http://127.0.0.1:${httpProxy.port}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.totalUpstreamTools, 28);
    assert.equal(health.exposedToolCount, 3);

    // Notification returns 202
    const notifRes = await fetch(httpProxy.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
    });
    assert.equal(notifRes.status, 202);

    // tools/list returns pruned k8s tools
    const listRes = await fetch(httpProxy.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.result.tools.length, 3);
    assert.ok(listJson.result.tools.some(t => t.name.startsWith('k8s_')));

    // tools/call forwards to upstream
    const callRes = await fetch(httpProxy.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'k8s_list_pods', arguments: { namespace: 'default' } }
      })
    });
    const callJson = await callRes.json();
    const payload = JSON.parse(callJson.result.content[0].text);
    assert.equal(payload.tool, 'k8s_list_pods');
    assert.deepEqual(payload.args, { namespace: 'default' });
  } finally {
    await httpProxy.close();
    await proxy.close();
    await upstream.close();
  }
});

test('E2E: CLI binary (bin/tool-prune-mcp.js) over stdio proxies HTTP + stdio upstreams cleanly', async () => {
  const httpUpstream = await startMockHttpMcpServer({
    name: 'http-up',
    tools: buildCatalogA()
  });

  // Inline tiny stdio MCP upstream executed via `node -e`
  const inlineStdioServer = [
    `const rl = require('node:readline').createInterface({ input: process.stdin });`,
    `const tools = ${JSON.stringify(buildCatalogB())};`,
    `rl.on('line', (line) => {`,
    `  if (!line.trim()) return;`,
    `  const m = JSON.parse(line);`,
    `  if (m.id === undefined) return;`,
    `  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'stdio-up', version: '1.0' } } }) + '\\n');`,
    `  else if (m.method === 'tools/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools } }) + '\\n');`,
    `  else if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ handledBy: 'stdio-up', tool: m.params.name, args: m.params.arguments }) }] } }) + '\\n');`,
    `  else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not found' } }) + '\\n');`,
    `});`
  ].join(' ');

  const stdioUpstreamSpec = `stdio://${process.execPath} -e ${JSON.stringify(inlineStdioServer)}`;

  const child = spawn(
    process.execPath,
    [
      CLI_BIN,
      '--query', 'get GitHub pull request diff and list open pull requests',
      '--top-k', '4',
      '--upstream', httpUpstream.url,
      '--upstream', stdioUpstreamSpec
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] }
  );

  const rl = readline.createInterface({ input: child.stdout });
  const responses = new Map();
  const waiters = new Map();

  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    if (waiters.has(msg.id)) {
      const resolve = waiters.get(msg.id);
      waiters.delete(msg.id);
      resolve(msg);
    } else {
      responses.set(msg.id, msg);
    }
  });

  const rpc = (id, method, params = {}) => {
    const p = new Promise((resolve, reject) => {
      if (responses.has(id)) {
        const val = responses.get(id);
        responses.delete(id);
        resolve(val);
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for id=${id} (${method})`)), 10000);
      waiters.set(id, (val) => {
        clearTimeout(timer);
        resolve(val);
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return p;
  };

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mcpfs', version: '0.1' } });
    assert.equal(init.result.serverInfo.name, 'tool-prune-mcp');

    const list = await rpc(2, 'tools/list');
    assert.equal(list.result.tools.length, 4);
    assert.ok(list.result.tools.some(t => t.name === 'github_list_pull_requests' || t.name === 'github_get_pr_diff'));

    const callStdio = await rpc(3, 'tools/call', {
      name: 'github_get_pr_diff',
      arguments: { repo: 'openai/mcpfs', pullNumber: '42' }
    });
    const stdioPayload = JSON.parse(callStdio.result.content[0].text);
    assert.equal(stdioPayload.handledBy, 'stdio-up');
    assert.equal(stdioPayload.tool, 'github_get_pr_diff');

    const callHttp = await rpc(4, 'tools/call', {
      name: 'sql_list_tables',
      arguments: { schema: 'public' }
    });
    const httpPayload = JSON.parse(callHttp.result.content[0].text);
    assert.equal(httpPayload.handledBy, 'http-up');
    assert.equal(httpPayload.tool, 'sql_list_tables');
  } finally {
    rl.close();
    child.stdin.end();
    child.kill('SIGTERM');
    await httpUpstream.close();
  }
});
