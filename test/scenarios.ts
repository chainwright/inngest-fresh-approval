// Both versions of the same refund, on a real Inngest dev server.
// docs  = the approval gate from Inngest's human-in-the-loop page
// fresh = the same gate through freshApproval()
import { Inngest, RetryAfterError } from "inngest";
import { serve } from "inngest/node";
import { createServer } from "node:http";
import { freshApproval, type Question } from "../src/index.ts";

type Order = { total: number; status: string; address: string; seenAt: Date; tags: { b: number; a: number } };
type Case = {
  name: string;
  world: Order;
  refunds: { amount: number; key: string }[];
  asked: Question<any>[];
  acts: number;
  onAsk: (q: { approvalId: string; round: number }) => Promise<void>;
  beforeAct?: (attempt: number) => void;
  afterAct?: (attempt: number) => void;
};

const PORT = Number(process.env.APP_PORT ?? 3457);
const inngest = new Inngest({ id: "refunds", isDev: true, baseUrl: process.env.INNGEST_URL });
const cases = new Map<string, Case>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const click = (approvalId: string, approved = true, reason?: string) =>
  inngest.send({ name: "agent/approval.response", data: { approvalId, approved, reason } });

const read = (c: Case) => ({ ...c.world, tags: { ...c.world.tags } });
async function pay(c: Case, amount: number, key: string) {
  c.acts++;
  c.beforeAct?.(c.acts);
  c.refunds.push({ amount, key });
  c.world.status = "refunded";
  c.afterAct?.(c.acts);
  return { refunded: amount };
}

const docs = inngest.createFunction(
  { id: "docs", retries: 2, triggers: [{ event: "docs/refund" }] },
  async ({ event, step }) => {
    const c = cases.get(event.data.case)!;
    const approvalId = event.data.approvalId as string;
    const order = await step.run("read-order", async () => read(c));
    await step.run("request-approval", async () => {
      c.asked.push({ approvalId, facts: order, round: 1, changes: [] });
      await c.onAsk({ approvalId, round: 1 });
    });
    const approval = await step.waitForEvent("wait-for-approval", {
      event: "agent/approval.response", match: "data.approvalId", timeout: "8s",
    });
    if (!approval) return { status: "timed_out" };
    if (!approval.data.approved) return { status: "rejected" };
    const result = await step.run("execute-action", async () => pay(c, order.total, approvalId));
    return { status: "done", result };
  },
);

const fresh = inngest.createFunction(
  { id: "fresh", retries: 2, triggers: [{ event: "fresh/refund" }] },
  async ({ event, step, runId }) => {
    const c = cases.get(event.data.case)!;
    return freshApproval(step, {
      id: "refund", runId, timeout: "8s", maxRounds: 3,
      facts: async () => { const { seenAt, tags, ...o } = read(c); return { ...o, seenAt, tags }; },
      ask: async (q) => { c.asked.push(q); await c.onAsk(q); },
      act: async (o, key) => pay(c, o.total, key),
      done: async (key) => {
        const r = c.refunds.find((x) => x.key === key);
        return r && { refunded: r.amount };
      },
    });
  },
);

const later = (ms: number, f: () => unknown) => { setTimeout(f, ms); };
type Setup = (c: Case) => void;
// askOnce: the docs version never asks twice, so there is nothing to compare.
const scenarios: Record<string, { askOnce?: false; setup: Setup; want: (c: Case, out: any) => boolean }> = {
  "nothing changed": {
    setup: (c) => { c.onAsk = async (q) => later(1500, () => click(q.approvalId)); },
    want: (c, o) => o?.status === "done" && c.refunds.length === 1 && c.refunds[0].amount === 90 && c.asked.length === 1,
  },
  "amount changed while waiting": {
    setup: (c) => { c.onAsk = async (q) => later(1500, () => { if (q.round === 1) c.world.total = 40; click(q.approvalId); }); },
    want: (c) => c.refunds.length === 1 && c.refunds[0].amount === 40 && c.asked.length === 2 && c.asked[1].changes[0]?.fact === "total",
  },
  "someone else already refunded it": {
    setup: (c) => { c.onAsk = async (q) => later(1500, () => { c.world.status = "refunded"; click(q.approvalId, q.round === 1); }); },
    want: (c, o) => c.refunds.length === 0 && o?.status === "rejected",
  },
  "changed between a failed try and the retry": {
    setup: (c) => {
      c.onAsk = async (q) => later(1500, () => click(q.approvalId, q.round === 1));
      c.beforeAct = (n) => { if (n === 1) { c.world.status = "refunded"; throw new RetryAfterError("payment API down", "1s"); } };
    },
    want: (c, o) => c.refunds.length === 0 && o?.status === "rejected",
  },
  "paid, then the connection dropped": {
    setup: (c) => {
      c.onAsk = async (q) => later(1500, () => click(q.approvalId));
      c.afterAct = (n) => { if (n === 1) throw new RetryAfterError("socket hang up", "1s"); };
    },
    want: (c, o) => o?.status === "done" && c.refunds.length === 1 && c.asked.length === 1,
  },
  "clicked before the ask step finished": {
    setup: (c) => { c.onAsk = async (q) => { await sleep(300); await click(q.approvalId); await sleep(700); }; },
    want: (c, o) => o?.status === "done" && c.refunds.length === 1,
  },
  "old button pressed after a new question": {
    askOnce: false,
    setup: (c) => {
      let first = "";
      c.onAsk = async (q) => later(1500, () => {
        if (q.round === 1) { first = q.approvalId; c.world.total = 40; click(first); }
        else { click(first); later(1500, () => click(q.approvalId, false)); }
      });
    },
    want: (c, o) => c.refunds.length === 0 && o?.status === "rejected",
  },
  "keeps changing": {
    askOnce: false,
    setup: (c) => { c.onAsk = async (q) => later(1200, () => { c.world.total++; click(q.approvalId); }); },
    want: (c, o) => c.refunds.length === 0 && o?.status === "kept_changing" && c.asked.length === 3,
  },
  "nobody answers": {
    setup: (c) => { c.onAsk = async () => {}; },
    want: (c, o) => c.refunds.length === 0 && o?.status === "timed_out",
  },
};

const app = createServer(serve({ client: inngest, functions: [docs, fresh] }));
await new Promise<void>((r) => app.listen(PORT, r));
await fetch(`http://localhost:${PORT}/api/inngest`, { method: "PUT" });
await sleep(1500);

async function output(eventId: string, ms = 45000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fetch(`${process.env.INNGEST_URL}/v1/events/${eventId}/runs`).then((x) => x.json()).catch(() => null);
    const run = r?.data?.[0];
    if (run && ["Completed", "Failed", "Cancelled"].includes(run.status)) return run.output;
    await sleep(400);
  }
  return { status: "no result" };
}

const rows = await Promise.all(Object.entries(scenarios).flatMap(([name, s], i) =>
  (s.askOnce === false ? ["fresh"] : ["docs", "fresh"]).map(async (kind) => {
    const id = `${kind}-${i}`;
    const c: Case = {
      name, refunds: [], asked: [], acts: 0, onAsk: async () => {},
      world: { total: 90, status: "paid", address: "12 Elm St", seenAt: new Date(0), tags: { b: 1, a: 2 } },
    };
    s.setup(c);
    cases.set(id, c);
    const { ids } = await inngest.send({ name: `${kind}/refund`, data: { case: id, approvalId: `${id}-approval` } });
    const out: any = await output(ids[0]);
    return { name, kind, ok: s.want(c, out), status: out?.status ?? JSON.stringify(out)?.slice(0, 80), asked: c.asked.length, refunds: c.refunds.map((r) => r.amount) };
  })));

for (const name of Object.keys(scenarios)) {
  for (const r of rows.filter((x) => x.name === name)) {
    console.log(`${r.ok ? "ok  " : "FAIL"} ${r.kind.padEnd(5)} ${name.padEnd(44)} ${String(r.status).padEnd(14)} asked ${r.asked}  refunded ${JSON.stringify(r.refunds)}`);
  }
}
const tally = (kind: string) => {
  const of = rows.filter((r) => r.kind === kind);
  return `${of.filter((r) => r.ok).length} of ${of.length}`;
};
console.log(`\nfresh: ${tally("fresh")}, docs: ${tally("docs")}`);
process.exit(rows.some((r) => r.kind === "fresh" && !r.ok) ? 1 : 0);
