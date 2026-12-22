// How early can a click be and still count? The click is sent from inside ask(),
// after 0, 50, 150 and 300 ms, 15 runs each.
import { Inngest } from "inngest";
import { serve } from "inngest/node";
import { createServer } from "node:http";
import { freshApproval } from "../src/index.ts";

const PORT = Number(process.env.APP_PORT ?? 3457);
const inngest = new Inngest({ id: "early", isDev: true, baseUrl: process.env.INNGEST_URL });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fn = inngest.createFunction(
  { id: "early", retries: 0, triggers: [{ event: "early/ask" }] },
  ({ event, step, runId }) => freshApproval(step, {
    id: "go", runId, timeout: "6s", maxRounds: 1,
    facts: async () => ({ ok: true }),
    ask: async (q) => {
      await sleep(event.data.wait);
      await inngest.send({ name: "agent/approval.response", data: { approvalId: q.approvalId, approved: true } });
    },
    act: async () => "acted",
  }),
);
const app = createServer(serve({ client: inngest, functions: [fn] }));
await new Promise<void>((r) => app.listen(PORT, r));
await fetch(`http://localhost:${PORT}/api/inngest`, { method: "PUT" });
await sleep(1500);
for (const wait of [0, 50, 150, 300]) {
  const got = await Promise.all(Array.from({ length: 15 }, async () => {
    const { ids } = await inngest.send({ name: "early/ask", data: { wait } });
    for (let i = 0; i < 60; i++) {
      const r: any = await fetch(`${process.env.INNGEST_URL}/v1/events/${ids[0]}/runs`).then((x) => x.json()).catch(() => null);
      const run = r?.data?.[0];
      if (run && run.status !== "Running" && run.output) return run.output.status;
      await sleep(250);
    }
    return "no result";
  }));
  console.log(`${wait} ms: ${got.filter((s) => s === "done").length} of 15 heard  ${JSON.stringify([...new Set(got)])}`);
}
process.exit(0);
