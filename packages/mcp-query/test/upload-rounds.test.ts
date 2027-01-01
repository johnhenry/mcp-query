// The gateway's open upload rounds: who makes room when all places are taken. The rest: mcp-gate/test/upload-relay.test.ts.
import { expect, it } from "vitest";
import type { ServerConnection } from "../src/core/connection.js";
import { UploadRounds } from "../src/server/uploadRelay.js";

it("when all places are taken, the caller who holds the most loses its oldest round", async () => {
  const rounds = new UploadRounds({ maxPending: 12 });
  const call = (principal: string) => ({ upstream: {} as ServerConnection, tool: "t", args: {}, principal });
  const [small, big] = [call("small"), call("big")];
  const first = await rounds.open(small, { uploaded: true });
  const held: string[] = [];
  for (let i = 0; i < 9; i++) held.push(await rounds.open(big, { uploaded: true }));
  // Ten names, one round each: eight of them cost "big" a round, none costs "small" its only one.
  for (let i = 0; i < 10; i++) await rounds.open(call(`name ${i}`), { uploaded: true });
  await expect(rounds.take(held[7]!, big)).rejects.toMatchObject({ code: -32602 });
  await expect(rounds.take(held[8]!, big)).resolves.toMatchObject({ uploaded: true });
  await expect(rounds.take(first, small)).resolves.toMatchObject({ uploaded: true });
});
