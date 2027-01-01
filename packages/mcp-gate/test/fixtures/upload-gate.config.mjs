// A gate config for the command: one in-process upstream that asks for an upload, then says which state came back.
import { InMemoryTransport, Server } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

const FILES = "io.modelcontextprotocol/files";
const file = { type: "object", "x-mcp-file": {}, properties: {}, required: ["id", "mimeType", "size"] };
const transport = () => {
  const [near, far] = InMemoryTransport.createLinkedPair();
  serveStdio(() => {
    const server = new Server({ name: "up", version: "1.0.0" }, { capabilities: { tools: {}, extensions: { [FILES]: { upload: {} } } } });
    server.setRequestHandler("tools/list", () => ({ tools: [{ name: "save", inputSchema: { type: "object", properties: { file } } }] }));
    server.setRequestHandler("tools/call", (req, ctx) => {
      const state = ctx.mcpReq.requestState();
      if (state !== undefined) return { content: [{ type: "text", text: `repeated with ${state}` }] };
      const uploads = [{ fileId: req.params.arguments.file.id, url: "https://files.example.com/u", credentials: "omit" }];
      return { resultType: "input_required", requestState: "state-of-upstream", _meta: { [FILES]: { uploads } } };
    });
    return server;
  }, { transport: far });
  return near;
};

export default {
  upstreams: { up: { transport, versions: ["2026-07-28"] } },
  experimental: { files: { upload: true, allowUploadHosts: ["files.example.com"] } },
};
