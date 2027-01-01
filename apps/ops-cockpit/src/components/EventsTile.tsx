// Live events of one server (io.modelcontextprotocol/events): its event types, and a feed for each one the operator
// follows. `useEvents` owns the subscription (polling, resume from the cursor, dedupe); closing the row or unmounting
// ends it. An event's `data` comes from outside systems: it is shown as text, never interpreted.

import { useState } from "react";
import { useEvents, useEventTypes } from "@johnhenry/mcp-query/react";
import { JsonView, SchemaForm, type JSONSchemaLike } from "@app-shared";

/** Newest events shown in a feed. */
const SHOWN = 20;

export function EventsTile({ server }: { server: string }) {
  const { types, error, isLoading } = useEventTypes(server);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="events" aria-label={`events of ${server}`}>
      <h3 className="drill__title">
        Events <span className="muted">· {types.length} types</span>
      </h3>
      {error && <p className="error">error: {error.message}</p>}
      {types.length === 0 && !error && <p className="muted">{isLoading ? "loading…" : "no event types offered"}</p>}
      <ul className="toollist">
        {types.map((t) => (
          <li key={t.name} className={`toolrow${open === t.name ? " toolrow--open" : ""}`}>
            <button type="button" className="toolrow__head" aria-expanded={open === t.name} onClick={() => setOpen((o) => (o === t.name ? null : t.name))}>
              <span className="toolrow__name">{t.title ?? t.name}</span>
              <span className="toolrow__chev">{open === t.name ? "▾" : "▸"}</span>
            </button>
            {open === t.name && (
              <div className="toolrow__body">
                {t.description && <p className="toolrow__desc">{t.description}</p>}
                <EventFeed server={server} name={t.name} inputSchema={t.inputSchema as JSONSchemaLike | undefined} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function EventFeed({ server, name, inputSchema }: { server: string; name: string; inputSchema?: JSONSchemaLike }) {
  const hasArgs = Object.keys(inputSchema?.properties ?? {}).length > 0;
  const [args, setArgs] = useState<Record<string, unknown> | null>(null);
  const { events, status, gaps, rejections, error, refresh } = useEvents(server, name, args ?? {}, { skip: args === null, maxBuffer: 200 });

  if (args === null) {
    return hasArgs ? (
      <SchemaForm schema={inputSchema} submitLabel="Follow" onSubmit={setArgs} />
    ) : (
      <button type="button" className="btn" onClick={() => setArgs({})}>
        Follow
      </button>
    );
  }
  return (
    <div className="watch__live">
      <div className="watch__controls">
        <span className={`tag ${status === "live" ? "tag--ro" : status === "error" ? "tag--dgr" : "tag--unk"}`}>{status}</span>
        <span className="muted">{events.length} received</span>
        <button type="button" className="btn" onClick={refresh}>
          poll now
        </button>
        <button type="button" className="btn btn--ghost" onClick={() => setArgs(null)}>
          stop
        </button>
      </div>
      {error && <p className="error">error: {error.message}</p>}
      {gaps.length > 0 && <p className="toolrow__warn">{gaps.length} gap(s): the server skipped events. Re-read the current state with a tool.</p>}
      {rejections.length > 0 && <p className="toolrow__warn">{rejections.length} malformed event(s) not shown.</p>}
      {events.length === 0 && !error && <p className="muted">no events yet</p>}
      <ol className="events__feed">
        {events
          .slice(-SHOWN)
          .reverse()
          .map((e) => (
            <li key={e.eventId}>
              <time className="muted" dateTime={e.timestamp}>
                {e.timestamp}
              </time>
              <JsonView value={e.data} />
            </li>
          ))}
      </ol>
    </div>
  );
}
