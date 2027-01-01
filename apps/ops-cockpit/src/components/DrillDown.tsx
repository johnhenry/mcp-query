// Drill-down for a selected server: its tools (re-rendered on list_changed via
// useTools), each with a "watch" toggle. Tools are classified three ways from their MCP
// annotations: read-only (readOnlyHint) → safe to watch; destructive (destructiveHint) →
// call-only; and *unannotated* → "unverified" (most real servers, incl. the demo
// `everything` server, annotate nothing) — watchable, but flagged so the operator confirms
// it's safe to poll. Treating "no annotation" as mutating would make watch unusable here.

import { useEffect, useState } from "react";
import { useTools, useResourceList, useServerState } from "@johnhenry/mcp-query/react";
import { isReadOnly, isDestructive, type Tool } from "@johnhenry/mcp-query";
import { JsonView } from "@app-shared";
import { WatchWidget } from "./WatchWidget.js";
import { EventsTile } from "./EventsTile.js";
import type { MCPClient } from "@johnhenry/mcp-query";

export function DrillDown({ client, server }: { client: MCPClient; server: string }) {
  const { state } = useServerState(server);
  const { tools } = useTools({ server });
  const { resources } = useResourceList({ server });
  const [open, setOpen] = useState<string | null>(null);

  // Re-render on capability changes (list_changed). useTools already subscribes to the
  // caps cache, but we also nudge on the client's capability stream for resilience.
  const [, force] = useState(0);
  useEffect(() => client.subscribeCapabilities((s) => s === server && force((n) => n + 1)), [client, server]);

  if (state === "failed" || state === "closed") {
    return (
      <section className="drill">
        <h2 className="drill__title">{server}</h2>
        <p className="error">Server is {state}. Tools unavailable until it reconnects.</p>
      </section>
    );
  }

  return (
    <section className="drill">
      <h2 className="drill__title">
        {server} <span className="muted">· {tools.length} tools · {resources.length} resources</span>
      </h2>

      {tools.length === 0 ? (
        <p className="muted">{state === "ready" ? "no tools advertised" : `server is ${state}…`}</p>
      ) : (
        <ul className="toollist">
          {tools.map((t) => (
            <ToolRow
              key={t.name}
              tool={t}
              server={server}
              open={open === t.name}
              onToggle={() => setOpen((o) => (o === t.name ? null : t.name))}
            />
          ))}
        </ul>
      )}

      {state === "ready" && client.connection(server)?.supports("events") && <EventsTile server={server} />}
    </section>
  );
}

function ToolRow({
  tool,
  server,
  open,
  onToggle,
}: {
  tool: Tool;
  server: string;
  open: boolean;
  onToggle: () => void;
}) {
  const readOnly = isReadOnly(tool);
  const destructive = isDestructive(tool);
  // Only explicitly-destructive tools are blocked; read-only and unannotated are watchable.
  const watchable = !destructive;
  const badge = readOnly ? (
    <span className="tag tag--ro">read-only</span>
  ) : destructive ? (
    <span className="tag tag--dgr">destructive</span>
  ) : (
    <span className="tag tag--unk">unverified</span>
  );
  return (
    <li className={`toolrow${open ? " toolrow--open" : ""}`}>
      <button type="button" className="toolrow__head" onClick={onToggle}>
        <span className="toolrow__name">{tool.name}</span>
        {badge}
        <span className="toolrow__chev">{open ? "▾" : "▸"}</span>
      </button>
      {open && (
        <div className="toolrow__body">
          {tool.description && <p className="toolrow__desc">{tool.description}</p>}
          {watchable ? (
            <>
              {!readOnly && (
                <p className="toolrow__warn">
                  ⚠ No <code>readOnlyHint</code> — this server didn't declare this tool read-only.
                  Confirm it's safe to call repeatedly before watching.
                </p>
              )}
              <WatchWidget
                server={server}
                toolName={tool.name}
                inputSchema={tool.inputSchema as never}
              />
            </>
          ) : (
            <div className="toolrow__nowatch">
              <p className="muted">Destructive tool — not watchable. Schema:</p>
              <JsonView value={tool.inputSchema ?? { type: "object" }} />
            </div>
          )}
        </div>
      )}
    </li>
  );
}
