import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { inProcessHome } from "./server-harness.mjs";

// What a follow-up message into a Task's chat does when a compaction ends its run.
//
// A Task that finished keeps its chat: the person reads the answer there and types
// the next ask into the same conversation. That run reaches pi and answers like any
// other — and on the machine it then stopped at the first compaction and never came
// back. The turn pi cuts short for a compaction, and the next turn it starts that is
// refused before it writes anything (`This operation was aborted`), leaves the work
// unfinished in a chat that reads idle. What carries such a turn on lives in
// `task-execution.ts`, in the watcher of a run that is registered; a message into a
// chat whose Task is already closed opens no attempt and registers no run, so nothing
// was listening at all and the chat simply ended. A Task still being worked on has a
// registered run, and resumes perfectly fine after the same compaction.
//
// A closed Task is not reopened by a line typed into its chat — no attempt, no status,
// no brief — but its run is the same kind of work in the same kind of chat, so it is
// watched the same way: the turn a compaction cut short is carried back on in that
// chat, bounded the same number of times, and the Task above it is left as it is.

const home = inProcessHome("pithagoras-task-followup-compaction-");
mkdirSync(path.join(home, "work"), { recursive: true });

const db = await import("../dist/db.js");
const tasks = await import("../dist/tasks.js");
const execution = await import("../dist/task-execution.js");
const briefs = await import("../dist/task-brief.js");
const { SdkPiClient } = await import("../dist/pi/sdk-client.js");
const { sessions } = await import("../dist/session-manager.js");
test.after(() => db.getDb().close());

/** Stands in for pi: an event bus the test drives, and a record of what it was asked. */
class FakePi extends EventEmitter {
  constructor(opts) {
    super();
    this.sessionId = opts.sessionId;
    this.sessionFile = path.join(opts.sessionDir ?? ".", "conversation.jsonl");
  }
  /** Whether a run is going; the manager asks before settling a prompt. */
  idle = true;
  prompts = [];
  isIdle() {
    return this.idle;
  }
  dialogsOpen() {
    return 0;
  }
  async getTools() {
    return [];
  }
  async getCommands() {
    return [];
  }
  async getState() {
    return {
      model: { id: "m", name: "M", provider: "p", contextWindow: 131_072, maxTokens: 16_384, input: ["text"] },
      thinkingLevel: "off",
    };
  }
  async abort() {}
  async shutdown() {}
  dispose() {}
  /** Accepting a message starts a run of its own, as a real pi's does. */
  async prompt(message) {
    this.prompts.push(message);
    this.idle = false;
    this.emit("event", { type: "agent_start" });
    return { outcome: "started" };
  }
  /** One turn of work: an answer that went on asking for tools. */
  async turn() {
    this.emit("event", { type: "turn_start" });
    this.emit(
      "event",
      { type: "message_end", message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: "working" }] } },
    );
    this.emit("event", { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: {} });
    this.emit("event", { type: "tool_execution_end", toolCallId: "call_1", toolName: "bash", result: { content: [] } });
    this.emit("event", { type: "message_end", message: { role: "toolResult", content: [] } });
    this.emit("event", { type: "turn_end" });
  }
  /** Where the run ends: the last answer, and how the model stopped. */
  async end(text = "all of it", stopReason = "stop", errorMessage) {
    this.emit(
      "event",
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason,
          ...(errorMessage ? { errorMessage } : {}),
          content: [{ type: "text", text: stopReason === "error" ? "" : text }],
        },
      },
    );
    this.emit("event", { type: "turn_end" });
    this.emit("event", { type: "agent_end", willRetry: false });
    this.idle = true;
    this.emit("event", { type: "agent_settled" });
  }
  /** pi's own auto-compaction, and the next turn it started that was refused. */
  async cutShort() {
    this.emit("event", { type: "compaction_start", reason: "threshold" });
    this.emit("event", { type: "compaction_end", reason: "threshold", willRetry: false, result: { summary: "the chat's summary" } });
    this.emit("event", { type: "turn_start" });
    await this.end("", "error", ABORTED);
  }
  /** The same run ending beside a compaction that found no cut to make. */
  async noCut() {
    this.emit("event", { type: "compaction_start", reason: "manual" });
    this.emit("event", { type: "compaction_end", reason: "manual", willRetry: false, errorMessage: NO_CUT });
    this.emit("event", { type: "turn_start" });
    await this.end("", "error", ABORTED);
  }
  /** A compaction aside, with the work going on past it. */
  async compactAside() {
    this.emit("event", { type: "compaction_start", reason: "threshold" });
    this.emit("event", { type: "compaction_end", reason: "threshold", willRetry: false, result: { summary: "the chat's summary" } });
  }
  /**
   * What `/compact` asks of pi: a cut of the conversation, with no run of its own.
   * `NO_CUT` is pi's answer of a chat whose part it reads has nothing left to take
   * out of it.
   */
  async compact() {
    this.emit("event", { type: "compaction_start", reason: "manual" });
    this.emit("event", { type: "compaction_end", reason: "manual", willRetry: false, errorMessage: NO_CUT });
    return { aborted: false };
  }
}

/** The words pi writes for a request it stopped mid-run, and for no cut to make. */
const ABORTED = "This operation was aborted";
const NO_CUT = "Compaction failed: Nothing to compact (session too small)";
/** The line the portal sends for a compaction's turn — SessionManager's own words. */
const PICK_UP = "Compaction detected, resume where you left off if needed.";
/** The marker a Task finishes on, on its own line. */
const MARKER = "<PROMISE>THIS TASK IS DONE</PROMISE>";
/** Carries the watcher is allowed before a run is concluded as an end. */
const COMPACT_CARRY_BUDGET = 3;

/** Every pi started, in order, and the fake behind each session. */
const started = [];
const pis = new Map();
SdkPiClient.create = async (opts) => {
  started.push(opts.sessionId);
  const pi = new FakePi(opts);
  pis.set(opts.sessionId, pi);
  return pi;
};

/** Lets the fire-and-forget run path reach pi and the watcher see what came. */
const flush = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits for an attempt to be written as settled. The completion check reads the
 * transcript with its own bounded waits before it decides, so a settled attempt
 * comes some time after the end that decided it; the limit is past that.
 */
async function settled(attemptId, limitMs = 12_000) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const row = db.getAttempt(attemptId);
    if (row && row.status !== "running") return row;
    if (Date.now() >= deadline) return row;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** The portal's own lines that carry an unfinished turn on, in order. */
const carries = (id) =>
  db.eventsSince(id, 0)
    .filter((r) => r.type === "portal_prompt")
    .map((r) => JSON.parse(r.payload))
    .filter((p) => p.resume);

let count = 0;
const work = () => path.join(home, "work");

/** A chat of its own, as the sidebar lists them. */
function chat(parentId = null) {
  const id = `tfup${++count}`;
  db.createSession({
    id,
    title: id,
    workspace: work(),
    executor: "host",
    kind: "task",
    ...(parentId ? { parent_id: parentId } : {}),
  });
  return id;
}

/**
 * A Task that ran in a chat of its own and closed on its marker: what a follow-up
 * message is typed into. The attempt is completed, the Task is closed, and its
 * brief is gone with the attempt — nothing of the run is left but the conversation.
 */
async function completedTask() {
  const t = tasks.createTask({ title: `tf${++count}`, workspace: work() });
  const { sessionId, attempt } = execution.startTask(t.id);
  await flush();
  await pis.get(sessionId).turn();
  await pis.get(sessionId).end(`everything is committed.\n\n${MARKER}`);
  await settled(attempt.id);
  assert.equal(db.getAttempt(attempt.id).status, "completed", "the marker closed the attempt");
  assert.equal(db.getTask(t.id).status, "completed", "and closed the Task");
  assert.equal(briefs.briefExists(sessionId), false, "the attempt's brief went with the attempt");
  const deadline = Date.now() + 5_000;
  while (execution.hasLiveTaskRun() && Date.now() < deadline) await flush(100);
  assert.equal(execution.hasLiveTaskRun(), false, "the queue's gate is open again before the follow-up");
  return { task: t, sessionId, attempt };
}

function reset() {
  started.length = 0;
  pis.clear();
  sessions.inRun.clear();
  sessions.compacting.clear();
  sessions.compactionInterruptedRun.clear();
  sessions.compactionResumePending.clear();
  sessions.cutOffResumePending.clear();
  sessions.cutOffCarries.clear();
  sessions.cutOffAnswer.clear();
  sessions.lastStopReason.clear();
  sessions.modelOutputLimit.clear();
  sessions.singleActiveClaiming.clear();
  sessions.singleActiveQueue = [];
}

test("a follow-up a compaction cut short is carried on in the same chat", async () => {
  try {
    const { task, sessionId, attempt } = await completedTask();
    const before = tasks.listAttemptsByTask(task.id).length;

    await sessions.prompt(sessionId, "and one more thing");
    await flush(200);
    const at = () => pis.get(sessionId);
    assert.deepEqual([...new Set(started)], [sessionId], "the follow-up works in the same session");

    await at().turn();
    await at().cutShort();
    await flush(400);

    assert.deepEqual(carries(sessionId).map((p) => p.resume), ["compaction"], "the turn was handed back to the same chat, said as the portal carrying it on");
    assert.ok(
      carries(sessionId).every((p) => p.message.startsWith(PICK_UP)),
      "and with the words a chat reads as a carry-on, not a new ask",
    );
    assert.equal(db.getSession(sessionId).status, "running", "the same chat is working again");
    assert.deepEqual([...new Set(started)], [sessionId], "no brand-new session took the work over");
    assert.equal(tasks.listAttemptsByTask(task.id).length, before, "a closed Task is not reopened by a follow-up: no attempt of it");
    assert.equal(db.getAttempt(attempt.id).status, "completed", "the attempt that closed it stays as it was");
    assert.equal(db.getTask(task.id).status, "completed", "and the Task stays closed");

    // The carried-on turn reaches its own end: nothing is written for it.
    await at().end("that is the follow-up done");
    await flush(400);
    assert.equal(db.getAttempt(attempt.id).status, "completed", "an end of the follow-up writes nothing to the attempt");
    assert.equal(db.getTask(task.id).status, "completed", "and nothing to the Task");
    assert.equal(execution.hasLiveTaskRun(), false, "and nothing is left watched in its name");
  } finally {
    await reset();
  }
});

test("a follow-up that ends on its own terms is left as the end it is", async () => {
  try {
    const { task, sessionId } = await completedTask();
    const before = tasks.listAttemptsByTask(task.id).length;

    await sessions.prompt(sessionId, "what did you commit?");
    await flush(200);
    const at = () => pis.get(sessionId);

    // A compaction aside, and the run going on past it to an answer of its own.
    await at().turn();
    await at().compactAside();
    await at().turn();
    await at().end("three files, in src/x");
    await flush(400);

    assert.deepEqual(carries(sessionId), [], "nothing was carried on beside an end that was the run's own");
    assert.equal(tasks.listAttemptsByTask(task.id).length, before, "no attempt of a closed Task");
    assert.equal(db.getTask(task.id).status, "completed", "the Task stays closed");
    assert.equal(execution.hasLiveTaskRun(), false, "and the follow-up leaves nothing going");
  } finally {
    await reset();
  }
});

test("a follow-up in a chat that cannot be cut is carried a bounded number of times", async () => {
  try {
    const { task, sessionId } = await completedTask();
    const before = tasks.listAttemptsByTask(task.id).length;
    await sessions.prompt(sessionId, "keep going on it");
    await flush(200);
    const at = () => pis.get(sessionId);

    // The shape that kept recurring on the machine: the run ends beside a compaction
    // that found no cut to make, again and again. The carries are bounded, and the
    // fourth such end is left as the end of that run — not written as anything of the
    // Task, which is already closed.
    for (let n = 0; n <= COMPACT_CARRY_BUDGET; n++) {
      await at().noCut();
      await flush(400);
    }

    assert.deepEqual(carries(sessionId).map((p) => p.resume).length, COMPACT_CARRY_BUDGET, "the carries are bounded");
    assert.equal(db.getSession(sessionId).status, "idle", "and the run is left ended rather than restarted forever");
    assert.equal(tasks.listAttemptsByTask(task.id).length, before, "still no attempt of it");
    assert.equal(db.getTask(task.id).status, "completed", "and the Task is where it was");
    assert.equal(execution.hasLiveTaskRun(), false, "nothing is left watched");
  } finally {
    await reset();
  }
});

test("a follow-up holds no queue gate while it runs", async () => {
  try {
    const { sessionId } = await completedTask();
    await sessions.prompt(sessionId, "one more thing");
    await flush(200);

    // The Task above it is closed, so the follow-up is nobody's attempt: a queue loop
    // is not held by a chat its person is reading in, the same as by an ordinary chat.
    assert.equal(execution.hasLiveTaskRun(), false, "the gate every queue loop reads stays open");
    assert.equal(db.getSession(sessionId).status, "running", "while the follow-up's own run goes");

    await pis.get(sessionId).end("answered");
    await flush(400);
  } finally {
    await reset();
  }
});

test("a follow-up whose line never reached pi leaves nothing watched", async () => {
  try {
    const { task, sessionId } = await completedTask();
    await sessions.prompt(sessionId, "one more thing");
    await flush(100);

    // What the chat path does when the line comes back as never sent — a Stop got
    // in front of it — is to hand back whatever was taken up for it.
    execution.abandonResumedRun(sessionId);

    assert.equal(execution.hasLiveTaskRun(), false, "nothing is watched in the Task's name");
    assert.equal(db.getTask(task.id).status, "completed", "and the closed Task is untouched");
  } finally {
    await reset();
  }
});

test("a command that found nothing to cut asks for no run", async () => {
  try {
    // A slash command completes inside `prompt()` without starting a turn of pi's, so
    // a `/compact` of an idle chat writes no answer. Its refusal of the room it was
    // asked for says the chat cannot be cut, not that a turn was left unfinished, and
    // picking that up would start a run nobody asked for.
    const { task, sessionId } = await completedTask();
    await sessions.prompt(sessionId, "/compact");
    await flush(600);

    assert.deepEqual(carries(sessionId), [], "no carry-on line into a chat that wrote nothing");
    assert.equal(db.getSession(sessionId).status, "idle", "the chat is idle where it was");
    assert.equal(db.getTask(task.id).status, "completed", "and the Task is untouched");
    assert.equal(execution.hasLiveTaskRun(), false, "and nothing is left watched");

    // The watching that line opened is over with it: the next message is taken up
    // again, and its turn is carried on as any follow-up's is.
    await sessions.prompt(sessionId, "now run the tests");
    await flush(200);
    await pis.get(sessionId).cutShort();
    await flush(400);
    assert.deepEqual(carries(sessionId).map((p) => p.resume), ["compaction"], "the next message's turn is carried on");
    await pis.get(sessionId).end("tests pass");
    await flush(400);
  } finally {
    await reset();
  }
});

test("an ordinary chat is left alone by the same compaction", async () => {
  try {
    // A chat with no Task's attempt pointing at it is nobody's work, and nothing of
    // this is owed to it: its run ends as it always has, with the person reading it.
    const sessionId = chat();
    await sessions.prompt(sessionId, "hello there");
    await flush(200);
    await pis.get(sessionId).cutShort();
    await flush(400);

    assert.deepEqual(carries(sessionId), [], "no carry-on line into an ordinary chat");
    assert.equal(db.getSession(sessionId).status, "idle", "the run ended where it ended");
    assert.equal(execution.hasLiveTaskRun(), false, "and nothing is watched");
  } finally {
    await reset();
  }
});
