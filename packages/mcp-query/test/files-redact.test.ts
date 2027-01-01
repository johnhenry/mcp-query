// What the devtools log keeps of a message when the files extension is on, and what a gateway hands to its caller.
import { expect, it } from "vitest";
import { FILES_EXT, withoutLocalDownloads } from "../src/core/filesExt.js";
import { redactFiles } from "../src/core/uploadRequests.js";

const meta = (m: object) => ({ other: 1, [FILES_EXT]: m });

it("redacts target URLs, headers, form fields, requestState and inline data, and nothing else", () => {
  const up = { fileId: "a", url: "https://h.example/u?sig=S1", method: "POST", headers: { "X-K": "S2" }, form: { fields: [{ name: "policy", value: "S3" }], fileField: "file" }, credentials: "omit" };
  const upload = redactFiles({ jsonrpc: "2.0", id: 1, result: { resultType: "input_required", requestState: "S4", _meta: meta({ uploads: [up, { fileId: "b", path: "/S5", credentials: "include" }, "odd"] }) } });
  expect(upload).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      resultType: "input_required",
      requestState: "[redacted]",
      _meta: meta({
        uploads: [
          { ...up, url: "https://h.example/[redacted]", headers: { "X-K": "[redacted]" }, form: { fields: [{ name: "policy", value: "[redacted]" }], fileField: "file" } },
          { fileId: "b", path: "/[redacted]", credentials: "include" },
          "odd",
        ],
      }),
    },
  });
  const task = redactFiles({ result: { taskId: "t", result: { content: [], _meta: meta({ downloads: [{ name: "a", url: "nonsense S6" }] }) } } });
  expect(JSON.stringify(task)).not.toMatch(/S\d/);
  const told = redactFiles({ method: "notifications/tasks", params: { taskId: "t", status: "completed", result: { content: [], requestState: "S9", _meta: meta({ downloads: [{ name: "a", url: "https://h.example/S10" }] }) } } });
  expect(told.params).toMatchObject({ taskId: "t", status: "completed", result: { requestState: "[redacted]", _meta: { [FILES_EXT]: { downloads: [{ name: "a", url: "https://h.example/[redacted]" }] } } } });
  const call = { id: 2, method: "tools/call", params: { name: "t", arguments: { f: { id: "a", mimeType: "a/b", size: 1, data: "S7" }, text: "kept", data: "kept" }, requestState: "S8" } };
  expect(redactFiles(call).params).toEqual({ name: "t", arguments: { f: { id: "a", mimeType: "a/b", size: 1, data: "[redacted]" }, text: "kept", data: "kept" }, requestState: "[redacted]" });
  expect(call.params.requestState).toBe("S8"); // the message on the wire is not touched
  for (const m of [{ method: "ping" }, { result: {} }, { error: { code: 1 } }, null]) expect(redactFiles(m)).toEqual(m);
});

it("a gateway keeps only the download targets its caller can use", () => {
  const url = { url: "https://h.example/d", credentials: "omit" };
  const result = { content: [], _meta: meta({ downloads: [url, { path: "/d", credentials: "omit" }, { ...url, credentials: "include" }, { ...url, path: null }] }) };
  expect(withoutLocalDownloads(result)).toEqual({ content: [], _meta: meta({ downloads: [url, { ...url, path: null }] }) });
  const fine = { content: [], _meta: meta({ downloads: [url] }) };
  expect(withoutLocalDownloads(fine)).toBe(fine);
  expect(withoutLocalDownloads(undefined)).toBeUndefined();
});
