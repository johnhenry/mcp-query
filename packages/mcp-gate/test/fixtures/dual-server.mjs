// A stdio MCP server that speaks both protocol generations; on 2026-07-28 its one tool answers with a file download target.
import { Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

const FILES = "io.modelcontextprotocol/files";
serveStdio(({ era }) => {
  const server = new Server({ name: "dual", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler("tools/list", () => ({ tools: [{ name: "export", inputSchema: { type: "object" } }] }));
  server.setRequestHandler("tools/call", () => {
    const downloads = [{ name: "a", mimeType: "a/b", size: 1, url: "https://files.example.com/d", credentials: "omit" }];
    return { content: [], ...(era === "modern" ? { _meta: { [FILES]: { downloads } } } : {}) };
  });
  return server;
}, {});
