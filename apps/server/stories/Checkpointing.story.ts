import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Checkpoint Rollback & Conversation Rewind", () => {
  const story = Story.make({ name: "checkpoint-rollback" });

  it.effect(
    "rolls back later completed runs, retires their plans and task lists, and keeps earlier plans active",
    () => {
      const t1 = Thread.ref("rollback-plans");
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-kept-tasks",
            kind: "todo_list",
            steps: [{ id: "step-1", text: "Kept step", status: "completed" }],
          }),
        ),
        Story.emit(Provider.assistantMessage(t1, "Turn 1 done")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-discarded-tasks",
            kind: "todo_list",
            steps: [{ id: "step-2", text: "Discarded step", status: "running" }],
          }),
        ),
        Story.emit(
          Provider.plan(t1, {
            id: "plan-discarded-proposed",
            kind: "proposed_plan",
            markdown: "# Discarded plan",
          }),
        ),
        Story.emit(Provider.turnCompleted(t1)),

        // Roll back to after turn 1 (ordinal 1) without touching workspace files.
        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, { threadId: t1 }),
        Story.succeed(Provider.rollbackThread),

        Story.runs(t1, ["completed", "rolled_back"]),
        Story.projection(t1, (p) => {
          const byId = new Map<string, string>(p.plans.map((plan) => [plan.id, plan.status]));
          assert.equal(byId.get("plan-kept-tasks"), "active");
          assert.equal(byId.get("plan-discarded-tasks"), "superseded");
          assert.equal(byId.get("plan-discarded-proposed"), "superseded");
        }),
      );
    },
  );

  it.effect("forgets context usage measured before a rewind to the thread start", () => {
    const t1 = Thread.ref("rollback-context-usage");
    return story(
      Story.runningTurn(t1, "measure context"),
      Story.emit(Provider.contextUsage(t1, { usedTokens: 42_000, maxTokens: 200_000 })),
      Story.emit(Provider.turnCompleted(t1)),

      Story.projection(t1, (p) => {
        assert.equal(p.providerThreads[0]?.contextUsage?.usedTokens, 42_000);
      }),

      // Rewind to ordinal 0 (thread start) clears measured context usage.
      Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
      Story.call(Provider.rollbackThread, { threadId: t1 }),
      Story.succeed(Provider.rollbackThread),

      Story.runs(t1, ["rolled_back"]),
      Story.projection(t1, (p) => {
        assert.isNull(p.providerThreads[0]?.contextUsage ?? null);
        assert.isEmpty(p.visibleTurnItems);
      }),
      Story.shell(t1, (shell) => {
        assert.isNull(shell.latestVisibleMessage);
        assert.deepEqual(shell.pendingBackgroundTasks ?? [], []);
      }),
    );
  });

  it.effect(
    "rewinds repeatedly across completed and interrupted runs without double-counting discarded turns",
    () => {
      const t1 = Thread.ref("rollback-repeated");
      return story(
        Story.runningTurn(t1, "turn 1"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 2")),
        Story.turnStarts(t1, "turn 2"),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "turn 3 (stopped)")),
        Story.turnStarts(t1, "turn 3 (stopped)"),
        Story.when(Thread.stop(t1)),
        Story.turnInterrupts(t1),

        // First rewind: drop turn 3 -> rolls back to turn 2 out of 3 active provider turns.
        Story.when(Thread.rollback(t1, 2, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, {
          threadId: t1,
          target: { type: "provider_turn", appRunOrdinal: 2 },
          turnCount: 3,
        }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["completed", "completed", "rolled_back"]),

        // Second rewind to ordinal 0: only 2 active turns remain (discarded turn 3 is not counted again).
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.call(Provider.rollbackThread, {
          threadId: t1,
          target: { type: "thread_start", appRunOrdinal: 0 },
          turnCount: 2,
        }),
        Story.succeed(Provider.rollbackThread),
        Story.runs(t1, ["rolled_back", "rolled_back", "rolled_back"]),
        Story.events(t1, (events) => {
          const rewound = events
            .filter((event) => event.type === "run.updated")
            .filter((event) => event.payload.status === "rolled_back");
          assert.lengthOf(rewound, 3);
          for (const event of rewound) {
            assert.equal(event.nodeId, event.payload.rootNodeId);
          }
        }),
      );
    },
  );

  it.effect("completes a side chat run with a missing checkpoint without snapshotting git", () => {
    const parent = Thread.ref("side-chat-parent");
    const side = Thread.ref("side-chat-child");
    return story(
      Story.runningTurn(parent, "parent turn"),
      Story.emit(Provider.turnCompleted(parent)),

      Story.when(Thread.fork(parent, side, { sideChat: true })),
      Story.when(Thread.send(side, "quick question")),
      Story.call(Provider.forkThread, { threadId: side }),
      Story.succeed(Provider.forkThread),
      Story.call(Provider.startTurn, { threadId: side, text: /quick question/ }),
      Story.succeed(Provider.startTurn),
      Story.emit(Provider.turnRunning(side)),
      Story.emit(Provider.assistantMessage(side, "quick answer")),
      Story.emit(Provider.turnCompleted(side)),

      Story.runs(side, ["completed"]),
      Story.projection(side, (p) => {
        const run = p.runs[0];
        assert.isNotNull(run?.checkpointId ?? null);
        const checkpoint = p.checkpoints.find((cp) => cp.id === run?.checkpointId);
        assert.equal(checkpoint?.status, "missing");
      }),
    );
  });

  const acpModel = { instanceId: ProviderInstanceId.make("acp"), model: "default" };
  const codexModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const nonTruncatingStory = Story.make({
    name: "checkpoint-rollback-lazy-cold",
    defaultModel: acpModel,
    providers: {
      acp: {
        driver: "antigravity",
        capabilities: {
          sessions: { supportsMultipleProviderThreadsPerSession: false },
          checkpointing: { providerCanRollbackConversation: false },
        },
        scriptOpenSession: true,
        scriptEnsureThread: true,
        scriptResumeThread: true,
      },
      codex: { driver: "codex", scriptOpenSession: true },
    },
  });
  const { acp, codex } = nonTruncatingStory.providers;
  const openAcp = (thread: ReturnType<typeof Thread.ref>) => [
    Story.call(acp.openSession, { threadId: thread, initialNativeThreadId: undefined }),
    Story.succeed(acp.openSession),
    Story.call(acp.ensureThread, { threadId: thread, forceNewNativeThread: undefined }),
    Story.succeed(acp.ensureThread),
  ];
  const acpTurn = (
    thread: ReturnType<typeof Thread.ref>,
    text: string,
    options: {
      readonly fresh?: boolean;
      readonly expectedText?: string | RegExp;
      readonly reply?: string;
    } = {},
  ) => [
    Story.when(Thread.send(thread, text)),
    ...(options.fresh ? openAcp(thread) : []),
    Story.call(acp.startTurn, { threadId: thread, text: options.expectedText ?? text }),
    Story.succeed(acp.startTurn),
    Story.emit(Provider.turnRunning(thread)),
    ...(options.reply === undefined
      ? []
      : [Story.emit(Provider.assistantMessage(thread, options.reply))]),
    Story.emit(Provider.turnCompleted(thread)),
  ];

  it.effect(
    "lazily resets a cold non-truncating session on rollback and recovers kept turns on the next turn",
    () => {
      const t1 = Thread.ref("cold-acp-rollback");
      return nonTruncatingStory(
        Story.when(Thread.create(t1)),
        ...acpTurn(t1, "keep this fact", { fresh: true, reply: "remembered alpha" }),
        ...acpTurn(t1, "discard this mistake", { reply: "bad beta" }),

        Story.emit(Provider.streamEnded(t1)),
        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
        Story.runs(t1, ["completed", "rolled_back"]),
        Story.projection(t1, (p) => {
          const pt = p.providerThreads[0];
          assert.isNull(pt?.nativeThreadRef ?? null);
          assert.isNull(pt?.nativeConversationHeadRef ?? null);
          assert.isNull(pt?.nativeMetadata ?? null);
          assert.isNull(pt?.contextUsage ?? null);
          assert.equal(pt?.status, "not_loaded");
          assert.equal(pt?.lastRunOrdinal, 1);
        }),

        ...acpTurn(t1, "continue from turn 1", {
          fresh: true,
          expectedText: /keep this fact[\s\S]*remembered alpha[\s\S]*continue from turn 1/,
        }),
        Story.runs(t1, ["completed", "rolled_back", "completed"]),
        Story.projection(t1, (p) => {
          const summaries = p.contextHandoffs.filter((h) => h.strategy === "full_thread_summary");
          assert.lengthOf(summaries, 1);
          assert.equal(summaries[0]?.delivery?.status, "inline");
          assert.include(summaries[0]?.summaryText ?? "", "keep this fact");
          assert.notInclude(summaries[0]?.summaryText ?? "", "discard this mistake");
          assert.isNotNull(p.providerThreads[0]?.nativeThreadRef ?? null);
          assert.equal(p.providerThreads[0]?.status, "idle");
        }),

        // Repeated cold rollback to thread start skips session open and starts clean without a handoff.
        Story.emit(Provider.streamEnded(t1)),
        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),
        Story.when(Thread.rollback(t1, 0, { restoreFiles: false })),
        Story.runs(t1, ["rolled_back", "rolled_back", "rolled_back"]),
        Story.projection(t1, (p) => {
          assert.isNull(p.providerThreads[0]?.nativeThreadRef ?? null);
          assert.isNull(p.providerThreads[0]?.lastRunOrdinal ?? null);
        }),
        ...acpTurn(t1, "fresh start", { fresh: true }),
        Story.projection(t1, (p) => {
          assert.lengthOf(
            p.contextHandoffs.filter((h) => h.targetRunId === p.runs[3]?.id),
            0,
          );
        }),
      );
    },
  );

  it.effect(
    "keeps warm non-truncating rollback and cold truncating rollback on provider rollbackThread",
    () => {
      const warmAcp = Thread.ref("warm-acp-rollback");
      const coldCodex = Thread.ref("cold-codex-rollback");
      return nonTruncatingStory(
        Story.when(Thread.create(warmAcp)),
        ...acpTurn(warmAcp, "turn 1", { fresh: true }),
        ...acpTurn(warmAcp, "turn 2"),
        Story.when(Thread.rollback(warmAcp, 1, { restoreFiles: false })),
        Story.call(acp.rollbackThread, { threadId: warmAcp }),
        Story.succeed(acp.rollbackThread),
        Story.runs(warmAcp, ["completed", "rolled_back"]),

        Story.when(Thread.create(coldCodex, { modelSelection: codexModel })),
        Story.when(Thread.send(coldCodex, "codex 1", { modelSelection: codexModel })),
        Story.call(codex.openSession, { threadId: coldCodex, initialNativeThreadId: undefined }),
        Story.succeed(codex.openSession),
        Story.call(codex.startTurn, { threadId: coldCodex, text: "codex 1" }),
        Story.succeed(codex.startTurn),
        Story.emit(Provider.turnRunning(coldCodex)),
        Story.emit(Provider.turnCompleted(coldCodex)),
        Story.emit(Provider.streamEnded(coldCodex)),
        Story.when(Thread.rollback(coldCodex, 0, { restoreFiles: false })),
        Story.call(codex.openSession, { threadId: coldCodex }),
        Story.succeed(codex.openSession),
        Story.call(codex.rollbackThread, { threadId: coldCodex }),
        Story.succeed(codex.rollbackThread),
        Story.runs(coldCodex, ["rolled_back"]),
      );
    },
  );

  it.effect(
    "delivers full thread history when switching away and back after a cold non-truncating rollback",
    () => {
      const t1 = Thread.ref("cold-acp-switch-round-trip");
      return nonTruncatingStory(
        Story.when(Thread.create(t1)),
        ...acpTurn(t1, "acp fact one", { fresh: true, reply: "acp answer one" }),
        ...acpTurn(t1, "acp mistake"),
        Story.emit(Provider.streamEnded(t1)),
        Story.when(Thread.rollback(t1, 1, { restoreFiles: false })),

        Story.when(Thread.send(t1, "codex middle", { modelSelection: codexModel })),
        Story.call(codex.openSession, { threadId: t1, initialNativeThreadId: undefined }),
        Story.succeed(codex.openSession),
        Story.call(codex.startTurn, {
          threadId: t1,
          text: /acp fact one[\s\S]*acp answer one[\s\S]*codex middle/,
        }),
        Story.succeed(codex.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.assistantMessage(t1, "codex reply")),
        Story.emit(Provider.turnCompleted(t1)),

        Story.when(Thread.send(t1, "back to acp", { modelSelection: acpModel })),
        Story.call(codex.unloadThread, { threadId: t1 }),
        Story.succeed(codex.unloadThread),
        ...openAcp(t1),
        Story.call(acp.startTurn, {
          threadId: t1,
          text: /acp fact one[\s\S]*acp answer one[\s\S]*codex middle[\s\S]*codex reply[\s\S]*back to acp/,
        }),
        Story.succeed(acp.startTurn),
        Story.emit(Provider.turnRunning(t1)),
        Story.emit(Provider.turnCompleted(t1)),
        Story.projection(t1, (p) => {
          const summaries = p.contextHandoffs.filter(
            (h) => h.targetRunId === p.runs[3]?.id && h.strategy === "full_thread_summary",
          );
          assert.lengthOf(summaries, 1);
          assert.notInclude(summaries[0]?.summaryText ?? "", "acp mistake");
        }),
      );
    },
  );

  it.effect(
    "recovers inherited fork history after a cold non-truncating rollback to thread start",
    () => {
      const parent = Thread.ref("cold-acp-fork-parent");
      const child = Thread.ref("cold-acp-fork-child");
      return nonTruncatingStory(
        Story.when(Thread.create(parent)),
        ...acpTurn(parent, "inherited parent fact", { fresh: true, reply: "parent answer" }),
        Story.when(Thread.fork(parent, child, { title: "Forked ACP thread" })),
        Story.when(Thread.send(child, "child mistake")),
        Story.call(acp.openSession, { threadId: child, initialNativeThreadId: undefined }),
        Story.succeed(acp.openSession),
        Story.call(acp.forkThread, { threadId: child }),
        Story.succeed(acp.forkThread),
        Story.call(acp.startTurn, { threadId: child, text: "child mistake" }),
        Story.succeed(acp.startTurn),
        Story.emit(Provider.turnRunning(child)),
        Story.emit(Provider.turnCompleted(child)),

        Story.emit(Provider.streamEnded(child)),
        Story.when(Thread.rollback(child, 0, { restoreFiles: false })),
        ...acpTurn(child, "child retry", {
          fresh: true,
          expectedText: /inherited parent fact[\s\S]*parent answer[\s\S]*child retry/,
        }),
        Story.projection(child, (p) => {
          const summaries = p.contextHandoffs.filter((h) => h.strategy === "full_thread_summary");
          assert.lengthOf(summaries, 1);
          assert.notInclude(summaries[0]?.summaryText ?? "", "child mistake");
        }),
      );
    },
  );
});
