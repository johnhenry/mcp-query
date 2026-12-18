// A minimal upstream MCP server built on the SDK directly (MockMCPServer drops `outputSchema` and `structuredContent`, which
// code mode's declarations are built from). One Server per connection, so a gate can reconnect.
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";

export interface RawTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, boolean>;
  handler: (args: Record<string, unknown>) => { content?: unknown[]; structuredContent?: unknown; isError?: boolean } | Promise<{ content?: unknown[]; structuredContent?: unknown; isError?: boolean }>;
}

export interface RawUpstream {
  /** Pass as `{ transport: up.transport }` in `upstreams`. */
  transport: () => InMemoryTransport;
  /** Every `tools/call` that reached this upstream. */
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  close(): Promise<void>;
}

export function rawUpstream(tools: RawTool[], name = "up"): RawUpstream {
  const calls: RawUpstream["calls"] = [];
  const servers: Server[] = [];
  return {
    calls,
    transport: () => {
      const [c, s] = InMemoryTransport.createLinkedPair();
      const server = new Server({ name, version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler("tools/list", () => ({
        tools: tools.map((t) => ({
          name: t.name,
          ...(t.description !== undefined ? { description: t.description } : {}),
          inputSchema: (t.inputSchema ?? { type: "object" }) as { type: "object" },
          ...(t.outputSchema ? { outputSchema: t.outputSchema as { type: "object" } } : {}),
          ...(t.annotations ? { annotations: t.annotations } : {}),
        })),
      }));
      server.setRequestHandler("tools/call", async (req) => {
        const args = (req.params.arguments ?? {}) as Record<string, unknown>;
        const tool = tools.find((t) => t.name === req.params.name);
        if (!tool) return { content: [{ type: "text", text: `unknown tool ${req.params.name}` }], isError: true } as never;
        calls.push({ name: req.params.name, args });
        const r = await tool.handler(args);
        return { content: r.content ?? [{ type: "text", text: JSON.stringify(r.structuredContent ?? null) }], ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}), ...(r.isError ? { isError: true } : {}) } as never;
      });
      servers.push(server);
      void server.connect(s);
      return c;
    },
    close: async () => {
      await Promise.all(servers.map((s) => s.close().catch(() => {})));
    },
  };
}

export const text = (t: string) => ({ content: [{ type: "text", text: t }] });
export const json = (v: unknown) => ({ content: [{ type: "text", text: JSON.stringify(v) }] });
export const structured = (v: unknown) => ({ structuredContent: v });
