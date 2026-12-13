export interface TextContent {
  type: "text";
  text: string;
}

export interface ToolResultEvent {
  toolName: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
  content?: TextContent[] | string;
  isError?: boolean;
  details?: Record<string, unknown>;
}

export interface BeforeAgentStartEvent {
  prompt?: string;
  systemPrompt?: string;
  messages?: unknown[];
}

export interface BeforeAgentStartResult {
  systemPrompt?: string;
  message?: {
    customType: string;
    content: string;
    display: boolean;
  };
}

export interface AgentEndEvent {
  aborted?: boolean;
  messages?: unknown[];
}

export interface ExtensionUI {
  notify?(message: string, level?: "info" | "warning" | "error"): void;
  setStatus?(id: string, text: string | undefined): void;
  select?(title: string, options: string[]): Promise<string | undefined>;
}

export interface ModelInfo {
  provider: string;
  id: string;
  name?: string;
}

export interface ModelRegistry {
  getAvailable?(): ModelInfo[];
  getAll?(): ModelInfo[];
}

export interface ExtensionContext {
  cwd?: string;
  sessionId?: string;
  model?: {
    provider?: string;
    id?: string;
  };
  modelRegistry?: ModelRegistry;
  ui?: ExtensionUI;
}

export interface RegisteredTool<TParams = Record<string, unknown>> {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute(
    toolCallId: string,
    params: TParams,
    signal: AbortSignal | undefined,
    onUpdate: ((update: unknown) => void) | undefined,
    ctx: ExtensionContext
  ): Promise<{ content: TextContent[]; details?: Record<string, unknown> }>;
}

export interface RegisteredCommand {
  description: string;
  handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
}

export interface ExtensionAPI {
  on(event: "session_start", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(
    event: "before_agent_start",
    handler: (
      event: BeforeAgentStartEvent,
      ctx: ExtensionContext
    ) => Promise<BeforeAgentStartResult | void> | BeforeAgentStartResult | void
  ): void;
  on(event: "tool_result", handler: (event: ToolResultEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "agent_end", handler: (event: AgentEndEvent, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: "session_compact", handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  on(event: string, handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void): void;
  registerTool<TParams = Record<string, unknown>>(tool: RegisteredTool<TParams>): void;
  registerCommand(name: string, command: RegisteredCommand): void;
}
