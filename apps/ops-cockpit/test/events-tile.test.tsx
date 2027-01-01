// The events tile of the drill-down: types listed, a feed that follows one of them, and its end when the operator stops.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MCPClient } from "@johnhenry/mcp-query";
import { MockMCPServer } from "@johnhenry/mcp-query/testing";
import { MCPProvider } from "@johnhenry/mcp-query/react";
import { DrillDown } from "../src/components/DrillDown.js";
import { versionsFor } from "../src/lib/serverConfig.js";

afterEach(cleanup);
const entry = { name: "ops", spec: { transport: "stdio" as const, command: "x" } };

async function open(events = true, modern = true) {
  const server = new MockMCPServer({
    tools: [{ name: "t" }],
    ...(events ? { events: { types: [{ name: "incident.created", description: "an incident was opened" }, { name: "deploy.done" }], nextPollMs: 20 } } : {}),
  });
  const client = new MCPClient({ servers: { ops: { transport: server.transport, versions: versionsFor({ ...entry, modern }) } } });
  await client.connect();
  render(
    <MCPProvider client={client}>
      <DrillDown client={client} server="ops" />
    </MCPProvider>,
  );
  return { server, client };
}

describe("EventsTile", () => {
  it("lists the event types, follows one, and stops polling when told to", async () => {
    const { server, client } = await open();
    fireEvent.click(await screen.findByRole("button", { name: /incident\.created/ }));
    expect(screen.getByText("an incident was opened")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Follow" }));
    await screen.findByText("live");
    expect(screen.getByText("no events yet")).toBeTruthy();
    server.events!.emit("incident.created", { title: "db <b>down</b>" });
    fireEvent.click(screen.getByRole("button", { name: "poll now" }));
    await waitFor(() => expect(document.querySelector(".events__feed")!.textContent).toContain("db <b>down</b>"));
    expect(document.querySelector(".events__feed b")).toBeNull();
    expect(screen.getByText("1 received")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "stop" }));
    const polls = server.events!.polls.length;
    await new Promise((r) => setTimeout(r, 60));
    expect(server.events!.polls.length).toBeLessThanOrEqual(polls + 1);
    expect(screen.getByRole("button", { name: "Follow" })).toBeTruthy();
    await client.close();
  });

  it("is not shown for a server without events", async () => {
    const { client } = await open(false);
    await screen.findByText("t");
    expect(screen.queryByText(/^Events/)).toBeNull();
    await client.close();
  });

  it("offers 2026-07-28 only to servers the operator marked", () => {
    expect(versionsFor(entry)).toBeUndefined();
    expect(versionsFor({ ...entry, modern: true })).toEqual(["2026-07-28", "2025-11-25"]);
  });
});
