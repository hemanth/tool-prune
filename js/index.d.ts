export interface JSONSchemaProperty {
  type?: string | string[];
  description?: string;
  enum?: Array<string | number | boolean>;
  properties?: Record<string, JSONSchemaProperty>;
  items?: JSONSchemaProperty;
  [key: string]: any;
}

export interface JSONSchema {
  type?: string;
  properties?: Record<string, JSONSchemaProperty>;
  required?: string[];
  [key: string]: any;
}

export interface ToolDefinition {
  name?: string;
  id?: string;
  title?: string;
  domain?: string;
  description?: string;
  summary?: string;
  criteria?: string;
  parameters?: JSONSchema;
  inputSchema?: JSONSchema;
  input_schema?: JSONSchema;
  schema?: JSONSchema;
  type?: 'function' | string;
  function?: {
    name: string;
    description?: string;
    parameters?: JSONSchema;
    [key: string]: any;
  };
  [key: string]: any;
}

export type ToolInput =
  | Record<string, string | Partial<ToolDefinition>>
  | ToolDefinition[];

export interface CustomDecisionChoiceResult {
  choice?: string;
  confidence?: number;
  probabilities?: Record<string, number>;
  [key: string]: any;
}

export interface CustomDecisionEngine {
  name?: string;
  choice(params: {
    state: any;
    question: string;
    options: Record<string, string>;
  }): Promise<CustomDecisionChoiceResult> | CustomDecisionChoiceResult;
}

export type CustomEngineFn = (
  query: any,
  criteria: Record<string, string>,
  options?: Partial<ToolPruneOptions>
) => Promise<CustomDecisionChoiceResult | CandidateTool[]> | CustomDecisionChoiceResult | CandidateTool[];

export interface ToolPruneOptions {
  apiKey?: string;
  endpoint?: string;
  model?: string;
  instructions?: string;
  engine?: 'typesafe' | 'turboquant' | 'turboquant-wasm' | CustomDecisionEngine | CustomEngineFn;
  threshold?: number;
  topK?: number | 'auto';
  k?: number | 'auto';
  auto?: boolean;
  minK?: number;
  maxK?: number;
  minScore?: number;
  minProbability?: number;
  minProb?: number;
  relativeThreshold?: number;
  cliffRatio?: number;
  dominantMargin?: number;
  allowEmpty?: boolean;
}

export interface CandidateTool<T = any> {
  name: string;
  probability: number;
  score?: number;
  tool?: T;
}

export interface SelectionResult<T = any> {
  tool: string;
  confidence: number;
  probability: number;
  topK: CandidateTool<T>[];
  autoSelected: CandidateTool<T>[];
  autoTools: T[];
  requiresGeneration: number;
  latency: number;
  engine?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
  raw?: any;
}

export function normalizeTools(tools: ToolInput): {
  criteria: Record<string, string>;
  registry: Map<string, any>;
};

export function autoSelectCandidates<T = any>(
  candidates: CandidateTool<T>[],
  options?: Partial<ToolPruneOptions>
): CandidateTool<T>[];

export class TurboQuantEngine {
  dim: number;
  qjlDim: number;
  constructor(dim?: number, qjlDim?: number, seed?: number);
  embedText(text: string): Float32Array;
  fit(tools: Record<string, any> | Map<string, any>): void;
  search(query: string, topK?: number): Array<{ name: string; probability: number; score: number }>;
}

export class ToolPruner<T = any> {
  criteria: Record<string, string>;
  registry: Map<string, T>;
  constructor(tools: ToolInput, options?: ToolPruneOptions);
  getEngine(options?: Partial<ToolPruneOptions>): ToolPruneOptions['engine'];
  select(query: string | Record<string, any>, options?: Partial<ToolPruneOptions>): Promise<SelectionResult<T>>;
  filter(query: string | Record<string, any>, options?: Partial<ToolPruneOptions>): Promise<T[]>;
  auto(query: string | Record<string, any>, options?: Partial<ToolPruneOptions>): Promise<T[]>;
  dispatch<R = any>(
    query: string | Record<string, any>,
    handlers: Record<string, (query: any, selection: SelectionResult<T>) => Promise<R> | R>,
    options?: Partial<ToolPruneOptions>
  ): Promise<R | SelectionResult<T>>;
}

export interface ToolPruneFn {
  <T = any>(query: string, tools: T[], options?: ToolPruneOptions): Promise<SelectionResult<T>>;
  (query: string, tools: ToolInput, options?: ToolPruneOptions): Promise<SelectionResult>;
  <T = any>(tools: T[], options?: ToolPruneOptions): ToolPruner<T>;
  (tools: ToolInput, options?: ToolPruneOptions): ToolPruner;
  auto<T = any>(query: string, tools: T[], options?: ToolPruneOptions): Promise<T[]>;
  auto(query: string, tools: ToolInput, options?: ToolPruneOptions): Promise<any[]>;
  ToolPruner: typeof ToolPruner;
  TurboQuantEngine: typeof TurboQuantEngine;
  normalizeTools: typeof normalizeTools;
  autoSelectCandidates: typeof autoSelectCandidates;
}

export interface McpUpstreamSpecObject {
  name?: string;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  request?: (method: string, params?: any) => Promise<any>;
  connect?: () => Promise<void>;
  close?: () => Promise<void>;
}

export type McpUpstreamSpec = string | McpUpstreamSpecObject;

export interface SchemaPruneOptions {
  maxDescriptionLength?: number;
  maxPropertyDescriptionLength?: number;
  stripKeys?: string[];
}

export interface McpPruningProxyOptions {
  upstreams: McpUpstreamSpec[];
  query?: string;
  topK?: number | 'auto';
  maxTokens?: number | null;
  allowEmpty?: boolean;
  pruneSchemas?: boolean;
  schemaPruneOptions?: SchemaPruneOptions;
  allowRetarget?: boolean;
  engine?: ToolPruneOptions['engine'];
  apiKey?: string;
  timeoutMs?: number;
  onNotification?: (notification: Record<string, any>) => void;
}

export function estimateTokens(value: any): number;
export function pruneToolSchema<T extends Record<string, any>>(tool: T, options?: SchemaPruneOptions): T;
export function parseUpstreamSpec(spec: McpUpstreamSpec, index?: number): Record<string, any>;

export class HttpMcpClient {
  name: string;
  url: string;
  constructor(options: { name: string; url: string; headers?: Record<string, string>; timeoutMs?: number });
  connect(): Promise<void>;
  notify(method: string, params?: any): Promise<void>;
  request(method: string, params?: any): Promise<any>;
  close(): Promise<void>;
}

export class StdioMcpClient {
  name: string;
  command: string;
  args: string[];
  constructor(options: { name: string; command: string; args?: string[]; env?: Record<string, string>; cwd?: string; timeoutMs?: number });
  connect(): Promise<void>;
  notify(method: string, params?: any): void;
  request(method: string, params?: any): Promise<any>;
  close(): Promise<void>;
}

export class McpPruningProxy {
  query: string;
  topK: number | 'auto';
  maxTokens: number | null;
  allowRetarget: boolean;
  constructor(options?: McpPruningProxyOptions);
  connect(): Promise<void>;
  refreshCatalog(): Promise<void>;
  getPrunedTools(overrides?: { query?: string; topK?: number | 'auto'; maxTokens?: number | null }): Promise<any[]>;
  listResources(): Promise<{ resources: any[] }>;
  readResource(params: { uri: string }): Promise<any>;
  listPrompts(): Promise<{ prompts: any[] }>;
  getPrompt(params: { name: string; arguments?: Record<string, any> }): Promise<any>;
  callTool(params: { name: string; arguments?: Record<string, any> }): Promise<any>;
  handleJsonRpc(message: Record<string, any>): Promise<Record<string, any> | null>;
  getStats(): Promise<{
    upstreams: string[];
    query: string;
    topK: number | 'auto';
    maxTokens: number | null;
    totalUpstreamTools: number;
    exposedToolCount: number;
    upstreamTokens: number;
    prunedTokens: number;
    tokenReductionPct: number;
  }>;
  close(): Promise<void>;
}

export function createMcpProxy(options?: McpPruningProxyOptions): McpPruningProxy;
export function serveStdio(
  proxy: McpPruningProxy,
  options?: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream }
): { rl: any; closed: Promise<void>; close: () => Promise<void> };
export function serveHttp(
  proxy: McpPruningProxy,
  options?: { port?: number; host?: string; path?: string }
): Promise<{ server: any; host: string; port: number; url: string; close: () => Promise<void> }>;

declare const toolPrune: ToolPruneFn;
export { toolPrune };
export default toolPrune;
