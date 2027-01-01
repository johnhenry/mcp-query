// EXPERIMENTAL, MAY CHANGE. The gateway's side of a relayed upload request (`io.modelcontextprotocol/files`).
//
// The consumer uploads straight to the targets and repeats the call. The gateway replaces the upstream's `requestState`
// by a token of its own and keeps the original here: so the repeat can be bound to the caller, the upstream connection,
// the tool and the arguments, works once, and a second upload request in the same logical call is recognised.

import type { ServerConnection } from "../core/connection.js";
import { argsHash } from "../core/keys.js";
import { invalidRequestState } from "./interactionRelay.js";

/** `GatewayOptions.uploads`. */
export interface UploadRelayOptions {
  /** How long the consumer has for the transfer and the repeated call, in ms. Default one hour. The upstream's own limits still apply. */
  timeoutMs?: number;
  /**
   * Most rounds open at once. Default 1000. One caller may hold at most a tenth of them, but at least 10. A caller over its
   * share loses its oldest round; when all places are taken, the caller who holds the most loses its oldest.
   */
  maxPending?: number;
}

/** The call a token belongs to. */
export interface UploadCall {
  /** The connection itself, not its name: an upstream replaced under the same name is another one. */
  upstream: ServerConnection;
  tool: string;
  args: Record<string, unknown>;
  principal?: unknown;
  partition?: string;
}

export interface UploadRound {
  /** The upstream's `requestState` (absent if it sent none). */
  requestState?: string;
  /** An upload request was passed on in this logical call. */
  uploaded: boolean;
  /** Hosts of the targets the consumer was given in this very round. */
  hosts?: string[];
}

const PREFIX = "gwup1.";
/** A server's state is kept in memory; the draft only needs it to hold a few bound values. */
const MAX_STATE = 64 * 1024;

const digest = async (v: unknown): Promise<string> =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(argsHash(v)) as never)), (b) => b.toString(16).padStart(2, "0")).join("");

export class UploadRounds {
  private readonly rounds = new Map<string, UploadRound & { upstream: ServerConnection; who: string; call: string; expires: number }>();
  private readonly timeoutMs: number;
  private readonly max: number;

  constructor(opts: UploadRelayOptions = {}) {
    this.timeoutMs = opts.timeoutMs ?? 3_600_000;
    this.max = opts.maxPending ?? 1000;
  }

  /** Is this `requestState` a token of a gateway (of any: whether it is a valid one is for `take` to say)? */
  static owns(state: unknown): state is string {
    return typeof state === "string" && state.startsWith(PREFIX);
  }

  private static who = (c: UploadCall): string => argsHash([c.partition ?? null, c.principal ?? null]);

  /** Keep a round; returns the token the consumer gets as `requestState`. */
  async open(call: UploadCall, round: UploadRound): Promise<string> {
    const hash = await digest([call.tool, call.args]);
    const who = UploadRounds.who(call);
    const now = Date.now();
    if ((round.requestState?.length ?? 0) > MAX_STATE) throw new Error("refused: the server's requestState is too large to keep");
    const held = new Map<string, string[]>(); // per caller, oldest first
    for (const [token, r] of this.rounds) {
      if (r.expires <= now) this.rounds.delete(token);
      else held.set(r.who, [...(held.get(r.who) ?? []), token]);
    }
    // Make room, never refuse: cancelled uploads must not block later ones until they expire.
    const own = held.get(who) ?? [];
    if (own.length >= Math.max(10, this.max / 10)) this.rounds.delete(own[0]!);
    else if (this.rounds.size >= this.max) this.rounds.delete([...held.values()].reduce((a, b) => (b.length > a.length ? b : a))[0]!);
    const token = PREFIX + crypto.randomUUID();
    this.rounds.set(token, { ...round, upstream: call.upstream, who, call: hash, expires: now + this.timeoutMs });
    return token;
  }

  /** The round of a repeated call, once. One and the same error for a token that is unknown, used, expired or someone else's. */
  async take(token: string, call: UploadCall): Promise<UploadRound> {
    const hash = await digest([call.tool, call.args]);
    const r = this.rounds.get(token);
    // A repeat that does not match leaves the round to the caller it belongs to.
    if (!r || r.expires <= Date.now() || r.upstream !== call.upstream || r.who !== UploadRounds.who(call) || r.call !== hash) throw invalidRequestState();
    this.rounds.delete(token);
    return r;
  }
}
