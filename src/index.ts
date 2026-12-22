import type { GetStepTools, Inngest } from "inngest";

type Step = Pick<GetStepTools<Inngest.Any>, "run" | "waitForEvent">;
type Facts = Record<string, unknown>;

export type Change = { fact: string; was: unknown; now: unknown };

export type Question<F extends Facts> = {
  /** Put this in the button. It is only good for this question. */
  approvalId: string;
  /** What the person is looking at. Show these, not a summary of them. */
  facts: F;
  /** 1 for the first question, 2 if the facts moved and we ask again. */
  round: number;
  /** What moved since the person said yes. Empty on round 1. */
  changes: Change[];
};

export type Options<F extends Facts, R> = {
  /** Step id. Unique inside the function. */
  id: string;
  /** Unique per run: pass the function's `runId`. */
  runId: string;
  /** Reads, from the source, everything the decision depends on. JSON values only. */
  facts: () => Promise<F>;
  /** Sends the question to a person. */
  ask: (question: Question<F>) => Promise<unknown>;
  /** Does the thing. Gets the facts the person approved, just read again. */
  act: (facts: F, approvalId: string) => Promise<R>;
  /**
   * Did an earlier attempt already do it? Return its result, or undefined.
   * Needed when `act` changes its own facts: if the network drops after the
   * refund and before Inngest hears about it, the retry sees "refunded".
   */
  done?: (approvalId: string) => Promise<R | undefined>;
  /** Event the button sends: { approvalId, approved, reason? }. */
  event?: string;
  /** How long each question stays open. */
  timeout?: string;
  /** How many times to ask before giving up. */
  maxRounds?: number;
  /** Per-fact comparison, for facts that may drift a little. */
  same?: { [K in keyof F]?: (was: F[K], now: F[K]) => boolean };
};

export type Outcome<R> =
  | { status: "done"; result: R; rounds: number }
  | { status: "rejected"; reason?: string; rounds: number }
  | { status: "timed_out"; rounds: number }
  | { status: "kept_changing"; changes: Change[]; rounds: number };

type Attempt<F, R> = { result: R } | { facts: F; changes: Change[] };

/** An approval that only counts while what the person saw is still true. */
export async function freshApproval<F extends Facts, R>(
  step: Step,
  o: Options<F, R>,
): Promise<Outcome<R>> {
  const event = o.event ?? "agent/approval.response";
  const maxRounds = o.maxRounds ?? 3;
  if (maxRounds < 1) throw new Error("maxRounds must be at least 1");

  let shown = (await step.run(`${o.id}: read facts`, o.facts)) as F;
  let changes: Change[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    const approvalId = `${o.runId}:${o.id}:${round}`;
    const question = { approvalId, facts: shown, round, changes };

    // Started together, so a quick click is not lost: a wait only hears events
    // sent after it began.
    const [answer] = await Promise.all([
      step.waitForEvent(`${o.id}: wait ${round}`, {
        event,
        if: `async.data.approvalId == ${JSON.stringify(approvalId)}`,
        timeout: o.timeout ?? "7d",
      }),
      step.run(`${o.id}: ask ${round}`, async () => {
        await o.ask(question);
      }),
    ]);

    if (!answer) return { status: "timed_out", rounds: round };
    if (answer.data.approved !== true) {
      return { status: "rejected", reason: answer.data.reason, rounds: round };
    }

    // Check and act share one step on purpose. Two steps would leave a gap
    // between them, and a retry of the second would skip the check.
    const attempt = (await step.run(`${o.id}: check and act ${round}`, async () => {
      const earlier = await o.done?.(approvalId);
      if (earlier !== undefined) return { result: earlier };
      const now = await o.facts();
      const moved = diff(shown, now, o.same);
      if (moved.length) return { facts: now, changes: moved };
      return { result: await o.act(now, approvalId) };
    })) as Attempt<F, R>;

    if (!("facts" in attempt)) {
      return { status: "done", result: attempt.result, rounds: round };
    }
    shown = attempt.facts;
    changes = attempt.changes;
  }
  return { status: "kept_changing", changes, rounds: maxRounds };
}

export function diff<F extends Facts>(was: F, now: F, same: Options<F, unknown>["same"] = {}): Change[] {
  const a = plain(was);
  const b = plain(now);
  const out: Change[] = [];
  for (const fact of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const both = fact in a && fact in b;
    const custom = same?.[fact as keyof F];
    const equal = both && custom
      ? custom(a[fact] as F[keyof F], b[fact] as F[keyof F])
      : stable(a[fact]) === stable(b[fact]);
    if (!equal) out.push({ fact, was: a[fact], now: b[fact] });
  }
  return out;
}

// `was` came back from Inngest as JSON, `now` is live. Compare like with like,
// or a Date would look changed every time.
const plain = (v: unknown): Facts => JSON.parse(JSON.stringify(v ?? {}));

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => `${JSON.stringify(k)}:${stable(x)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "undefined";
}
