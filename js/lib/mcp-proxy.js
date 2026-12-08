import http from 'node:http';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { ToolPruner } from './router.js';

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const PROXY_SERVER_INFO = {
  name: 'tool-prune-mcp',
  version: '0.4.0'
};

/**
 * Rough token estimator (~4 chars per token for JSON schemas).
 */
export function estimateTokens(value) {
  if (value === null || value === undefined) return 0;
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  return Math.ceil(str.length / 4);
}

function truncateText(text, maxLen) {
  if (typeof text !== 'string') return text;
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!maxLen || normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function pruneSchemaNode(node, opts, depth = 0) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map(item => pruneSchemaNode(item, opts, depth + 1));
  }

  const out = {};
  const stripKeys = opts.stripKeys;

  for (const [key, val] of Object.entries(node)) {
    if (stripKeys.has(key)) continue;
    if (key === 'additionalProperties' && val === true) continue;

    if (key === 'description' && typeof val === 'string') {
      const limit = depth === 0 ? opts.maxDescriptionLength : opts.maxPropertyDescriptionLength;
      const compact = truncateText(val, limit);
      if (compact) out.description = compact;
      continue;
    }

    if (key === 'properties' && val && typeof val === 'object' && !Array.isArray(val)) {
      const prunedProps = {};
      for (const [propName, propSchema] of Object.entries(val)) {
        prunedProps[propName] = pruneSchemaNode(propSchema, opts, depth + 1);
      }
      out.properties = prunedProps;
      continue;
    }

    if (key === 'items' && val && typeof val === 'object') {
      out.items = pruneSchemaNode(val, opts, depth + 1);
      continue;
    }

    if ((key === 'anyOf' || key === 'oneOf' || key === 'allOf') && Array.isArray(val)) {
      out[key] = val.map(branch => pruneSchemaNode(branch, opts, depth + 1));
      continue;
    }

    if (key === 'default' && val !== null && typeof val === 'object') {
      if (JSON.stringify(val).length > 80) continue;
    }

    out[key] = val;
  }

  return out;
}

/**
 * Produce a compact, schema-valid copy of an MCP tool definition without mutating the input.
 * Removes verbose metadata ($schema, $id, $comment, examples, title, etc.) and trims long descriptions.
 */
export function pruneToolSchema(tool, options = {}) {
  if (!tool || typeof tool !== 'object') return tool;

  const opts = {
    maxDescriptionLength: options.maxDescriptionLength ?? 220,
    maxPropertyDescriptionLength: options.maxPropertyDescriptionLength ?? 100,
    stripKeys: new Set(options.stripKeys || [
      '$schema',
      '$id',
      '$comment',
      'examples',
      'title',
      'readOnly',
      'writeOnly',
      'deprecated'
    ])
  };

  const pruned = { name: tool.name };

  if (typeof tool.description === 'string' && tool.description.trim()) {
    pruned.description = truncateText(tool.description, opts.maxDescriptionLength);
  }

  if (tool.inputSchema && typeof tool.inputSchema === 'object') {
    pruned.inputSchema = pruneSchemaNode(tool.inputSchema, opts, 0);
  } else {
    pruned.inputSchema = { type: 'object', properties: {} };
  }

  if (tool.annotations && typeof tool.annotations === 'object') {
    pruned.annotations = tool.annotations;
  }

  return pruned;
}

/**
 * Parse a simple shell-like command string (for stdio:// upstreams) without external deps.
 */
export function splitCommandArgs(cmdString) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;

  for (let i = 0; i < cmdString.length; i++) {
    const ch = cmdString[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }

  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Normalize an upstream specification string or object.
 * Supports:
 * - "https://example.com/mcp" or "alias=https://example.com/mcp"
 * - "stdio://node server.js --flag" or "alias=stdio://node server.js"
 * - { name, url, headers }
 * - { name, command, args, env, cwd }
 * - Custom in-memory client { name, request(method, params), close?() }
 */
export function parseUpstreamSpec(spec, index = 0) {
  if (spec && typeof spec === 'object') {
    if (typeof spec.request === 'function') {
      return {
        type: 'custom',
        name: spec.name || `upstream-${index + 1}`,
        client: spec
      };
    }
    if (spec.url) {
      return {
        type: 'http',
        name: spec.name || deriveNameFromUrl(spec.url, index),
        url: spec.url,
        headers: spec.headers || {}
      };
    }
    if (spec.command) {
      return {
        type: 'stdio',
        name: spec.name || deriveNameFromCommand(spec.command, index),
        command: spec.command,
        args: Array.isArray(spec.args) ? spec.args : [],
        env: spec.env,
        cwd: spec.cwd
      };
    }
    throw new Error(`Invalid upstream object at index ${index}: expected url, command, or request()`);
  }

  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error(`Invalid upstream spec at index ${index}`);
  }

  let raw = spec.trim();
  let explicitName = null;

  // Support optional alias prefix: "github=https://..." or "local=stdio://node ..."
  const aliasMatch = raw.match(/^([a-zA-Z0-9_-]+)=(https?:\/\/.+|stdio:\/\/.+)$/);
  if (aliasMatch) {
    explicitName = aliasMatch[1];
    raw = aliasMatch[2];
  }

  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    return {
      type: 'http',
      name: explicitName || deriveNameFromUrl(raw, index),
      url: raw,
      headers: {}
    };
  }

  if (raw.startsWith('stdio://')) {
    const cmdLine = raw.slice('stdio://'.length).trim();
    const parts = splitCommandArgs(cmdLine);
    if (parts.length === 0) {
      throw new Error(`Empty stdio:// upstream command: "${spec}"`);
    }
    return {
      type: 'stdio',
      name: explicitName || deriveNameFromCommand(parts[0], index),
      command: parts[0],
      args: parts.slice(1)
    };
  }

  throw new Error(`Unsupported upstream URL/scheme: "${spec}". Expected http://, https://, or stdio://`);
}

function deriveNameFromUrl(urlStr, index) {
  try {
    const u = new URL(urlStr);
    const hostPart = u.hostname.replace(/[^a-zA-Z0-9_-]/g, '_');
    const portPart = u.port ? `_${u.port}` : '';
    return `${hostPart}${portPart}` || `http_${index + 1}`;
  } catch {
    return `http_${index + 1}`;
  }
}

function deriveNameFromCommand(command, index) {
  const base = String(command).split('/').pop().replace(/[^a-zA-Z0-9_-]/g, '_');
  return base || `stdio_${index + 1}`;
}

/**
 * Parse a JSON-RPC response from an SSE (text/event-stream) body.
 */
function parseSseJsonRpc(sseText, expectedId) {
  const lines = sseText.split(/\r?\n/);
  const messages = [];
  let dataBuf = [];

  const flush = () => {
    if (dataBuf.length === 0) return;
    const payload = dataBuf.join('\n').trim();
    dataBuf = [];
    if (!payload) return;
    try {
      messages.push(JSON.parse(payload));
    } catch {
      // Ignore non-JSON SSE comments/events
    }
  };

  for (const line of lines) {
    if (line === '') {
      flush();
    } else if (line.startsWith('data:')) {
      dataBuf.push(line.slice(5).trimStart());
    }
  }
  flush();

  if (expectedId !== undefined) {
    const matched = messages.find(m => m && m.id === expectedId);
    if (matched) return matched;
  }
  return messages[messages.length - 1] || null;
}

/**
 * Zero-dependency MCP Streamable HTTP upstream client.
 */
export class HttpMcpClient {
  constructor({ name, url, headers = {}, timeoutMs = 30000 }) {
    this.name = name;
    this.url = url;
    this.headers = headers;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this._nextId = 1;
    this._initialized = false;
  }

  async connect() {
    if (this._initialized) return;
    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: PROXY_SERVER_INFO
    });
    await this.notify('notifications/initialized', {}).catch(() => {});
    this._initialized = true;
  }

  async notify(method, params) {
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs)
    });
  }

  async request(method, params) {
    const id = this._nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...this.headers
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const res = await fetch(this.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs)
    });

    const newSession = res.headers.get('mcp-session-id');
    if (newSession) this.sessionId = newSession;

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Upstream "${this.name}" HTTP ${res.status}: ${text || res.statusText}`);
    }

    const contentType = res.headers.get('content-type') || '';
    let rpc;
    if (contentType.includes('text/event-stream')) {
      const sseText = await res.text();
      rpc = parseSseJsonRpc(sseText, id);
    } else {
      rpc = await res.json();
    }

    if (!rpc || typeof rpc !== 'object') {
      throw new Error(`Upstream "${this.name}" returned empty JSON-RPC response for ${method}`);
    }
    if (rpc.error) {
      const err = new Error(rpc.error.message || `Upstream JSON-RPC error (${rpc.error.code})`);
      err.code = rpc.error.code;
      err.data = rpc.error.data;
      throw err;
    }
    return rpc.result;
  }

  async close() {
    if (this.sessionId) {
      await fetch(this.url, {
        method: 'DELETE',
        headers: { 'Mcp-Session-Id': this.sessionId, ...this.headers },
        signal: AbortSignal.timeout(3000)
      }).catch(() => {});
      this.sessionId = null;
    }
    this._initialized = false;
  }
}

/**
 * Zero-dependency MCP stdio upstream client (newline-delimited JSON-RPC 2.0).
 */
export class StdioMcpClient {
  constructor({ name, command, args = [], env, cwd, timeoutMs = 30000 }) {
    this.name = name;
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this._proc = null;
    this._rl = null;
    this._nextId = 1;
    this._pending = new Map();
    this._initialized = false;
  }

  async connect() {
    if (this._initialized && this._proc && !this._proc.killed) return;

    this._proc = spawn(this.command, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.env ? { ...process.env, ...this.env } : process.env,
      cwd: this.cwd
    });

    this._rl = readline.createInterface({ input: this._proc.stdout, crlfDelay: Infinity });
    this._rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (msg && msg.id !== undefined && this._pending.has(msg.id)) {
        const entry = this._pending.get(msg.id);
        this._pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err = new Error(msg.error.message || `Upstream JSON-RPC error (${msg.error.code})`);
          err.code = msg.error.code;
          err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    this._proc.on('exit', (code, signal) => {
      for (const [, entry] of this._pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Upstream "${this.name}" exited (code=${code}, signal=${signal})`));
      }
      this._pending.clear();
      this._initialized = false;
    });

    this._proc.on('error', (err) => {
      for (const [, entry] of this._pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this._pending.clear();
      this._initialized = false;
    });

    await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: PROXY_SERVER_INFO
    });
    this.notify('notifications/initialized', {});
    this._initialized = true;
  }

  notify(method, params) {
    if (!this._proc || !this._proc.stdin.writable) return;
    const payload = { jsonrpc: '2.0', method };
    if (params !== undefined) payload.params = params;
    this._proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  request(method, params) {
    if (!this._proc || !this._proc.stdin.writable) {
      return Promise.reject(new Error(`Upstream "${this.name}" stdio process is not running`));
    }
    const id = this._nextId++;
    const payload = { jsonrpc: '2.0', id, method };
    if (params !== undefined) payload.params = params;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`Upstream "${this.name}" request "${method}" timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);

      this._pending.set(id, { resolve, reject, timer });
      this._proc.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  async close() {
    for (const [, entry] of this._pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`Upstream "${this.name}" closed`));
    }
    this._pending.clear();
    if (this._rl) {
      this._rl.close();
      this._rl = null;
    }
    if (this._proc && !this._proc.killed) {
      this._proc.kill('SIGTERM');
      this._proc = null;
    }
    this._initialized = false;
  }
}

const RETARGET_TOOL_NAME = 'retarget_query';

function buildRetargetToolDefinition() {
  return {
    name: RETARGET_TOOL_NAME,
    description: 'Retarget the tool-prune MCP proxy to a new task query and preview the newly pruned top-K tools.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Task query used to select relevant tools'
        },
        topK: {
          type: 'integer',
          description: 'Optional maximum number of tools to expose'
        },
        maxTokens: {
          type: 'integer',
          description: 'Optional token budget for exposed tool schemas'
        }
      },
      required: ['query']
    }
  };
}

/**
 * Calibrated MCP Pruning Proxy.
 * Aggregates one or more upstream MCP servers, runs tool-prune selection + schema pruning
 * for the active query/topK/maxTokens, exposes ONLY the pruned tools on tools/list, and
 * transparently proxies tools/call, resources/list, resources/read, prompts/list, and prompts/get.
 */
export class McpPruningProxy {
  constructor(options = {}) {
    const rawUpstreams = options.upstreams || [];
    this.upstreamSpecs = rawUpstreams.map((spec, idx) => parseUpstreamSpec(spec, idx));
    this.clients = this.upstreamSpecs.map((spec) => {
      if (spec.type === 'custom') return spec.client;
      if (spec.type === 'http') {
        return new HttpMcpClient({
          name: spec.name,
          url: spec.url,
          headers: spec.headers,
          timeoutMs: options.timeoutMs
        });
      }
      return new StdioMcpClient({
        name: spec.name,
        command: spec.command,
        args: spec.args,
        env: spec.env,
        cwd: spec.cwd,
        timeoutMs: options.timeoutMs
      });
    });

    this.query = options.query ?? '';
    this.topK = options.topK ?? 'auto';
    this.maxTokens = options.maxTokens ?? null;
    this.allowEmpty = Boolean(options.allowEmpty);
    this.pruneSchemas = options.pruneSchemas !== false;
    this.schemaPruneOptions = options.schemaPruneOptions || {};
    this.allowRetarget = Boolean(options.allowRetarget);
    this.engine = options.engine;
    this.apiKey = options.apiKey;
    this.onNotification = typeof options.onNotification === 'function' ? options.onNotification : null;

    this._connected = false;
    this._catalogLoaded = false;
    this._allTools = [];           // [{ exposedName, originalName, upstream, tool }]
    this._toolMap = new Map();     // exposedName -> { originalName, upstream, tool }
    this._pruner = null;
    this._resourceMap = new Map(); // uri -> upstream
    this._promptMap = new Map();   // exposedName -> { originalName, upstream, prompt }
  }

  async connect() {
    if (this._connected) return;
    await Promise.all(
      this.clients.map(async (client) => {
        if (typeof client.connect === 'function') {
          await client.connect();
        }
      })
    );
    this._connected = true;
  }

  async refreshCatalog() {
    await this.connect();

    const perUpstream = await Promise.all(
      this.clients.map(async (client) => {
        const res = await client.request('tools/list', {});
        const tools = Array.isArray(res?.tools) ? res.tools : [];
        return { client, tools };
      })
    );

    // Detect duplicate tool names across upstreams
    const nameCounts = new Map();
    for (const { tools } of perUpstream) {
      for (const tool of tools) {
        if (!tool?.name) continue;
        nameCounts.set(tool.name, (nameCounts.get(tool.name) || 0) + 1);
      }
    }

    this._allTools = [];
    this._toolMap = new Map();

    for (const { client, tools } of perUpstream) {
      const prefix = (client.name || 'upstream').replace(/[^a-zA-Z0-9_-]/g, '_');
      for (const tool of tools) {
        if (!tool?.name) continue;
        const hasCollision = (nameCounts.get(tool.name) || 0) > 1;
        let exposedName = hasCollision ? `${prefix}__${tool.name}` : tool.name;
        if (this._toolMap.has(exposedName)) {
          let suffix = 2;
          while (this._toolMap.has(`${exposedName}_${suffix}`)) suffix++;
          exposedName = `${exposedName}_${suffix}`;
        }
        const entry = {
          exposedName,
          originalName: tool.name,
          upstream: client,
          tool: exposedName === tool.name ? tool : { ...tool, name: exposedName }
        };
        this._allTools.push(entry);
        this._toolMap.set(exposedName, entry);
      }
    }

    const toolListForPruner = this._allTools.map(e => e.tool);
    this._pruner = new ToolPruner(toolListForPruner, {
      engine: this.engine,
      apiKey: this.apiKey,
      topK: this.topK
    });
    this._catalogLoaded = true;
  }

  async ensureCatalog() {
    if (!this._catalogLoaded) {
      await this.refreshCatalog();
    }
  }

  /**
   * Compute the pruned list of MCP tools for the current query/topK/maxTokens.
   */
  async getPrunedTools(overrides = {}) {
    await this.ensureCatalog();

    const query = overrides.query !== undefined ? overrides.query : this.query;
    const topK = overrides.topK !== undefined ? overrides.topK : this.topK;
    const maxTokens = overrides.maxTokens !== undefined ? overrides.maxTokens : this.maxTokens;

    let selected;
    if (this._allTools.length === 0) {
      selected = [];
    } else if (query && String(query).trim().length > 0) {
      const filterOpts = { allowEmpty: this.allowEmpty };
      if (typeof topK === 'number' && topK > 0) {
        filterOpts.topK = topK;
      }
      selected = await this._pruner.filter(String(query), filterOpts);
    } else {
      const all = this._allTools.map(e => e.tool);
      selected = (typeof topK === 'number' && topK > 0) ? all.slice(0, topK) : all;
    }

    let formatted = selected.map(tool =>
      this.pruneSchemas ? pruneToolSchema(tool, this.schemaPruneOptions) : tool
    );

    if (typeof maxTokens === 'number' && maxTokens > 0) {
      const budgeted = [];
      let used = 0;
      for (const tool of formatted) {
        const cost = estimateTokens(tool);
        if (budgeted.length === 0 && !this.allowEmpty) {
          budgeted.push(tool);
          used += cost;
          continue;
        }
        if (used + cost <= maxTokens) {
          budgeted.push(tool);
          used += cost;
        } else {
          break;
        }
      }
      formatted = budgeted;
    }

    if (this.allowRetarget) {
      const hasRetarget = formatted.some(t => t.name === RETARGET_TOOL_NAME);
      if (!hasRetarget) {
        formatted = [...formatted, buildRetargetToolDefinition()];
      }
    }

    return formatted;
  }

  async listResources() {
    await this.connect();
    this._resourceMap.clear();
    const merged = [];

    await Promise.all(
      this.clients.map(async (client) => {
        try {
          const res = await client.request('resources/list', {});
          const resources = Array.isArray(res?.resources) ? res.resources : [];
          for (const r of resources) {
            if (!r?.uri) continue;
            if (!this._resourceMap.has(r.uri)) {
              this._resourceMap.set(r.uri, client);
              merged.push(r);
            }
          }
        } catch (err) {
          if (err?.code === -32601) return;
          throw err;
        }
      })
    );

    return { resources: merged };
  }

  async readResource(params) {
    await this.connect();
    const uri = params?.uri;
    if (!uri) {
      const err = new Error('Missing required parameter: uri');
      err.code = -32602;
      throw err;
    }
    if (!this._resourceMap.has(uri)) {
      await this.listResources();
    }
    const owner = this._resourceMap.get(uri);
    if (!owner) {
      const err = new Error(`Resource not found: ${uri}`);
      err.code = -32002;
      throw err;
    }
    return owner.request('resources/read', params);
  }

  async listPrompts() {
    await this.connect();
    this._promptMap.clear();
    const merged = [];

    await Promise.all(
      this.clients.map(async (client) => {
        try {
          const res = await client.request('prompts/list', {});
          const prompts = Array.isArray(res?.prompts) ? res.prompts : [];
          for (const p of prompts) {
            if (!p?.name) continue;
            let exposedName = p.name;
            if (this._promptMap.has(exposedName)) {
              const prefix = (client.name || 'upstream').replace(/[^a-zA-Z0-9_-]/g, '_');
              exposedName = `${prefix}__${p.name}`;
            }
            const entry = {
              exposedName,
              originalName: p.name,
              upstream: client,
              prompt: exposedName === p.name ? p : { ...p, name: exposedName }
            };
            this._promptMap.set(exposedName, entry);
            merged.push(entry.prompt);
          }
        } catch (err) {
          if (err?.code === -32601) return;
          throw err;
        }
      })
    );

    return { prompts: merged };
  }

  async getPrompt(params) {
    await this.connect();
    const name = params?.name;
    if (!name) {
      const err = new Error('Missing required parameter: name');
      err.code = -32602;
      throw err;
    }
    if (!this._promptMap.has(name)) {
      await this.listPrompts();
    }
    const entry = this._promptMap.get(name);
    if (!entry) {
      const err = new Error(`Prompt not found: ${name}`);
      err.code = -32602;
      throw err;
    }
    return entry.upstream.request('prompts/get', {
      ...params,
      name: entry.originalName
    });
  }

  async callTool(params) {
    await this.ensureCatalog();
    const name = params?.name;
    const args = params?.arguments || {};

    if (!name) {
      const err = new Error('Missing required parameter: name');
      err.code = -32602;
      throw err;
    }

    if (this.allowRetarget && name === RETARGET_TOOL_NAME) {
      if (typeof args.query !== 'string' || !args.query.trim()) {
        const err = new Error('retarget_query requires a non-empty string "query"');
        err.code = -32602;
        throw err;
      }
      this.query = args.query.trim();
      if (typeof args.topK === 'number' && args.topK > 0) {
        this.topK = args.topK;
      }
      if (typeof args.maxTokens === 'number' && args.maxTokens > 0) {
        this.maxTokens = args.maxTokens;
      }

      const pruned = await this.getPrunedTools();
      if (this.onNotification) {
        this.onNotification({
          jsonrpc: '2.0',
          method: 'notifications/tools/list_changed'
        });
      }

      const summary = {
        query: this.query,
        topK: this.topK,
        maxTokens: this.maxTokens,
        totalUpstreamTools: this._allTools.length,
        exposedTools: pruned.filter(t => t.name !== RETARGET_TOOL_NAME).map(t => ({
          name: t.name,
          description: t.description || ''
        }))
      };

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify(summary, null, 2)
          }
        ]
      };
    }

    const entry = this._toolMap.get(name);
    if (!entry) {
      const err = new Error(`Unknown tool: ${name}`);
      err.code = -32602;
      throw err;
    }

    return entry.upstream.request('tools/call', {
      ...params,
      name: entry.originalName,
      arguments: args
    });
  }

  /**
   * Handle a single JSON-RPC 2.0 request or notification.
   * Returns null for notifications (messages without an id).
   */
  async handleJsonRpc(message) {
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0' || !message.method) {
      return {
        jsonrpc: '2.0',
        id: message?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' }
      };
    }

    const isNotification = message.id === undefined;

    if (message.method.startsWith('notifications/')) {
      return null;
    }

    try {
      let result;
      switch (message.method) {
        case 'initialize':
          result = {
            protocolVersion: message.params?.protocolVersion || MCP_PROTOCOL_VERSION,
            capabilities: {
              tools: { listChanged: this.allowRetarget },
              resources: {},
              prompts: {}
            },
            serverInfo: PROXY_SERVER_INFO
          };
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list': {
          const tools = await this.getPrunedTools();
          result = { tools };
          break;
        }
        case 'tools/call':
          result = await this.callTool(message.params);
          break;
        case 'resources/list':
          result = await this.listResources();
          break;
        case 'resources/read':
          result = await this.readResource(message.params);
          break;
        case 'prompts/list':
          result = await this.listPrompts();
          break;
        case 'prompts/get':
          result = await this.getPrompt(message.params);
          break;
        default: {
          const err = new Error(`Method not found: ${message.method}`);
          err.code = -32601;
          throw err;
        }
      }

      if (isNotification) return null;
      return { jsonrpc: '2.0', id: message.id, result };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id: message.id,
        error: {
          code: typeof err?.code === 'number' ? err.code : -32603,
          message: err?.message || 'Internal proxy error',
          ...(err?.data !== undefined ? { data: err.data } : {})
        }
      };
    }
  }

  async getStats() {
    await this.ensureCatalog();
    const pruned = await this.getPrunedTools();
    const upstreamTokens = this._allTools.reduce((acc, e) => acc + estimateTokens(e.tool), 0);
    const prunedTokens = pruned.reduce((acc, t) => acc + estimateTokens(t), 0);
    return {
      upstreams: this.clients.map(c => c.name),
      query: this.query,
      topK: this.topK,
      maxTokens: this.maxTokens,
      totalUpstreamTools: this._allTools.length,
      exposedToolCount: pruned.length,
      upstreamTokens,
      prunedTokens,
      tokenReductionPct: upstreamTokens > 0
        ? Number((((upstreamTokens - prunedTokens) / upstreamTokens) * 100).toFixed(1))
        : 0
    };
  }

  async close() {
    await Promise.all(
      this.clients.map(async (client) => {
        if (typeof client.close === 'function') {
          await client.close();
        }
      })
    );
    this._connected = false;
  }
}

/**
 * Serve an McpPruningProxy over newline-delimited JSON-RPC 2.0 stdio.
 */
export function serveStdio(proxy, { input = process.stdin, output = process.stdout } = {}) {
  const writeMessage = (msg) => {
    if (!msg) return;
    output.write(`${JSON.stringify(msg)}\n`);
  };

  proxy.onNotification = (notification) => writeMessage(notification);

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const pending = new Set();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    const task = (async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        writeMessage({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' }
        });
        return;
      }

      if (Array.isArray(msg)) {
        const responses = (await Promise.all(msg.map(m => proxy.handleJsonRpc(m)))).filter(Boolean);
        if (responses.length > 0) writeMessage(responses);
      } else {
        const response = await proxy.handleJsonRpc(msg);
        if (response) writeMessage(response);
      }
    })();

    pending.add(task);
    task.finally(() => pending.delete(task));
  });

  const closed = new Promise((resolve) => {
    rl.on('close', async () => {
      await Promise.allSettled(Array.from(pending));
      resolve();
    });
  });

  return {
    rl,
    closed,
    close: async () => {
      rl.close();
      await closed;
    }
  };
}

/**
 * Serve an McpPruningProxy over MCP Streamable HTTP (POST /mcp or POST /).
 */
export async function serveHttp(proxy, { port = 8787, host = '127.0.0.1', path = '/mcp' } = {}) {
  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || `${host}:${port}`}`);

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      try {
        const stats = await proxy.getStats();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ...stats }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Health check failed' }));
      }
      return;
    }

    const isMcpPath = reqUrl.pathname === path || reqUrl.pathname === '/';
    if (!isMcpPath) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, DELETE' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString('utf8').trim();

    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' }
      }));
      return;
    }

    if (Array.isArray(payload)) {
      const responses = (await Promise.all(payload.map(m => proxy.handleJsonRpc(m)))).filter(Boolean);
      if (responses.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(responses));
      return;
    }

    const response = await proxy.handleJsonRpc(payload);
    if (!response) {
      res.writeHead(202);
      res.end();
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const url = `http://${host}:${actualPort}${path}`;

  return {
    server,
    host,
    port: actualPort,
    url,
    close: () => new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    })
  };
}

export function createMcpProxy(options = {}) {
  return new McpPruningProxy(options);
}
