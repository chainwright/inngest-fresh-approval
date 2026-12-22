# inngest-fresh-approval

An agent asks on Monday: refund order 1234, $90? Someone says yes on Thursday. By then support has already refunded half of it.

`step.waitForEvent()` holds that question open for a week without trouble. The run remembers Monday's $90, though, and Monday's $90 is what goes out. This helper makes the yes count only while what the person saw is still true. If something moved, it asks again and says what.

It's one file, [`src/index.ts`](src/index.ts). Copy it into your project.

```ts
export const refund = inngest.createFunction(
  { id: "refund", triggers: [{ event: "agent/refund.proposed" }] },
  async ({ event, step, runId }) => {
    const { orderId } = event.data;
    return freshApproval(step, {
      id: "refund",
      runId,
      facts: async () => {
        const order = await db.orders.get(orderId);
        return { total: order.total, status: order.status };
      },
      ask: ({ approvalId, facts, changes }) => slack.askForRefund({ approvalId, facts, changes }),
      act: (facts, key) => payments.refund(orderId, facts.total, { idempotencyKey: key }),
      done: (key) => payments.findRefund({ idempotencyKey: key }),
    });
  },
);
```

The button sends `agent/approval.response` with `{ approvalId, approved, reason? }`. You get back `done`, `rejected`, `timed_out` or `kept_changing`.

Only put things in `facts` that would change the person's mind. An `updatedAt` in there means asking again for nothing. For a value that drifts, pass `same: { price: (was, now) => Math.abs(was - now) < 1 }`.

## What happens when

Same refund, twice, on a real Inngest dev server. The left column follows the approval gate on Inngest's [human-in-the-loop page](https://www.inngest.com/docs/durable-execution/durable-agents/human-in-the-loop), with the order read before the question.

| While the person was thinking | Page's gate | This helper |
|---|---|---|
| Nothing changed | refunds $90 | refunds $90, asks once |
| The amount dropped to $40 | refunds $90 | asks again, refunds $40 |
| Someone else refunded it | refunds $90 | asks again |
| Payment API failed, then someone else refunded it before the retry | refunds $90 | asks again |
| The refund went out and the connection dropped | refunds twice | refunds once, through `done` |
| They clicked before the ask step had finished | never hears the click | refunds $90 |
| Nobody answered | times out | times out |

The double refund isn't the page's fault. It leaves the action to you, and an idempotency key there fixes it too.

## Three choices that matter

The check and the action share one step. In separate steps, a retry of the action reuses the old check and skips the new facts.

The question and the wait start together. A wait only hears events sent after it begins, so asking first can lose a fast answer. I sent the click from inside `ask`, 60 times with 0 to 300 ms of delay, and all 60 were heard.

Every question gets its own `approvalId`. Pressing the old button after a new question does nothing.

## Run it

```bash
npm install
npm test            # 9 cases, about 20 seconds, no Inngest account
npm run test:early  # the 60 fast clicks
```

I also broke the protections one at a time, eight of them, and each break fails at least one of these.

## Limits

- Between the last read and your action there are still a few milliseconds. If that matters, make the write conditional on `facts`.
- `facts` must be JSON.
- Tested with `inngest` 4.28 on the dev server, not on Inngest Cloud.

MIT. Built by [AutoMate AI](https://automate-ai.live).
