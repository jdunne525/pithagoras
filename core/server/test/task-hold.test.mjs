import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";

const home = mkdtempSync(path.join(tmpdir(), "pithagoras-task-hold-"));
/** A fresh throwaway project folder every call, so nothing leaks between tests. */
const ws = () => {
  const w = path.join(home, "ws", randomUUID());
  mkdirSync(w, { recursive: true });
  return w;
};
// The database opens on first import using DATA_DIR, so point it at a throwaway
// folder before anything that touches db.js loads.
process.env.DATA_DIR = path.join(home, "data");
mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.WORKSPACE_ROOT = path.join(home, "root");
mkdirSync(process.env.WORKSPACE_ROOT, { recursive: true });

const db = await import("../dist/db.js");
const tasks = await import("../dist/tasks.js");
const execution = await import("../dist/task-execution.js");
const queue = await import("../dist/task-queue.js");
const { SdkPiClient } = await import("../dist/pi/sdk-client.js");
const { sessions } = await import("../dist/session-manager.js");
const { default: express } = await import("express");
const { tasksRouter } = await import("../dist/api/tasks.js");

/**
 * Putting a Task on hold.
 *
 * A Task the person set aside is not work: the queue walks past it as though the
 * row were not in the list, so what was queued behind it is taken rather than
 * stalled behind, and nothing opens an attempt of it. Releasing the hold makes it
 * queue work again — a Task left reading failed or stopped there would stall the
 * loop on the very Task that was just let go, so a release returns it to pending
 * the way Rerun does, and one click is enough.
 */

const app = express();
app.use(express.json());
app.use("/api", tasksRouter());
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}/api`;
const send = async (url, method = "GET", body) => {
  const res = await fetch(base + url, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
test.after(() => {
  server.close();
  db.getDb().close();
});

// --- the flag, beside the state -------------------------------------------------

test("a Task put on hold keeps the state it was in, and keeps it across what happens while held", () => {
  const task = tasks.createTask({ workspace: ws(), title: "set aside" });
  assert.equal(task.on_hold, 0, "a fresh Task is not held");

  const held = tasks.setTaskHold(task.id, true);
  assert.equal(held.on_hold, 1);
  assert.equal(held.status, "pending", "holding says nothing about how the Task stands");

  // What it reads while held is still its own lifecycle, untouched by the flag.
  tasks.startAttempt(task.id);
  assert.equal(tasks.getTask(task.id).status, "running", "a state change reaches it as it always did");
  tasks.finishAttempt(tasks.listAttemptsByTask(task.id)[0].id, "failed");
  tasks.setTaskStatus(task.id, "failed");
  assert.deepEqual([tasks.getTask(task.id).status, tasks.getTask(task.id).on_hold], ["failed", 1], "the hold outlives the state it was put aside in");
});

test("releasing a hold puts a Task that is not done back where the queue can take it", () => {
  const task = tasks.createTask({ workspace: ws(), title: "failed and held" });
  tasks.setTaskStatus(task.id, "failed");
  db.updateTaskFields(task.id, { attempts: 3 });
  assert.equal(tasks.setTaskHold(task.id, true).on_hold, 1);

  const released = tasks.setTaskHold(task.id, false);
  assert.deepEqual(
    [released.on_hold, released.status, released.attempts, released.completed_at],
    [0, "pending", 0, null],
    "back on the queue with the spent budget cleared, exactly as Rerun leaves it",
  );
});

test("a Task finished while held is done rather than held, and releasing a done Task leaves it done", () => {
  const task = tasks.createTask({ workspace: ws(), title: "finished by hand" });
  tasks.setTaskHold(task.id, true);
  const done = tasks.completeTask(task.id);
  assert.deepEqual([done.status, done.on_hold], ["completed", 0], "nothing is left held that the queue would have skipped");

  // Held again over a done Task — the flag is allowed, it simply means nothing:
  // releasing it must not put a finished Task back on the queue.
  tasks.setTaskHold(task.id, true);
  const released = tasks.setTaskHold(task.id, false);
  assert.deepEqual([released.on_hold, released.status], [0, "completed"], "a done Task stays done");
});

// --- through the routes ---------------------------------------------------------

test("POST /hold holds a Task, and /unhold releases it; /start refuses one that is held", async () => {
  const task = tasks.createTask({ workspace: ws(), title: "through the route" });
  const held = await send(`/projects/anywhere/tasks/${task.id}/hold`, "POST");
  assert.equal(held.status, 200);
  assert.equal(held.body.on_hold, 1);
  assert.equal(held.body.status, "pending", "the state it had is what it still reads");

  const refused = await send(`/projects/anywhere/tasks/${task.id}/start`, "POST");
  assert.equal(refused.status, 400, "a held Task is not work, so it cannot be started");
  assert.deepEqual(tasks.listAttemptsByTask(task.id), [], "nothing was opened for it");
  assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get().n, 0, "and no session was made for it");

  const released = await send(`/projects/anywhere/tasks/${task.id}/unhold`, "POST");
  assert.equal(released.status, 200);
  assert.equal(released.body.on_hold, 0);
});

test("holding a Task whose run is going settles it stopped, and releasing it puts it back on the queue", async () => {
  const task = tasks.createTask({ workspace: ws(), title: "mid-run" });
  execution.startTask(task.id);
  assert.equal(db.getTask(task.id).status, "running", "a run of it is going");
  try {
    const held = await send(`/projects/anywhere/tasks/${task.id}/hold`, "POST");
    assert.deepEqual([held.body.status, held.body.on_hold], ["stopped", 1], "nothing keeps working on a Task set aside");
    assert.equal(tasks.listAttemptsByTask(task.id)[0].status, "stopped", "its run is kept as history, as a Stop leaves it");
    assert.equal(execution.hasLiveTaskRun(), false, "the run itself was unwound");

    const released = await send(`/projects/anywhere/tasks/${task.id}/unhold`, "POST");
    assert.deepEqual([released.body.status, released.body.on_hold, released.body.attempts], ["pending", 0, 0], "the release is enough to have the queue take it again");
  } finally {
    await endRunning();
    await reset();
  }
});

test("a hold of a Task there is not is said as a missing Task, not applied to nothing", async () => {
  assert.equal((await send(`/projects/anywhere/tasks/no-such-task/hold`, "POST")).status, 404);
  assert.equal((await send(`/projects/anywhere/tasks/no-such-task/unhold`, "POST")).status, 404);
});

// --- what the queue does with it -----------------------------------------------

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
  /** The end of the run: with the completion promise on its own line the Task is
   *  done, without it the attempt is judged failed. */
  async end(withPromise = false) {
    this.emit(
      "event",
      {
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: withPromise ? "Done.\n\n<PROMISE>THIS TASK IS DONE</PROMISE>" : "all of it" }],
        },
      },
    );
    this.emit("event", { type: "turn_end" });
    this.emit("event", { type: "agent_end", willRetry: false });
    this.idle = true;
    this.emit("event", { type: "agent_settled" });
  }
}

/** Every pi started, in order, and the fake behind each session. */
const started = [];
const pis = new Map();
SdkPiClient.create = async (opts) => {
  started.push(opts.sessionId);
  const pi = new FakePi(opts);
  pis.set(opts.sessionId, pi);
  return pi;
};

/** The Task a session was started for: the attempt row that names it. */
const taskOf = (sessionId) =>
  db.getDb().prepare("SELECT task_id FROM task_attempts WHERE session_id = ?").get(sessionId)?.task_id;

/** Lets the fire-and-forget run path reach pi and the watcher see what came. */
const flush = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `check` answers, saying whether it did before the limit. */
async function until(check, limitMs = 30_000) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** A Task in a folder of its own: what the queue runs, and the watcher watches. */
let count = 0;
const task = (w) => tasks.createTask({ title: `th${++count}`, workspace: w });

/** Unwinds what a test left running, without judging it. */
async function endRunning() {
  for (const sessionId of [...started]) execution.abortLiveRun(taskOf(sessionId));
  await flush(500);
}

function reset() {
  started.length = 0;
  pis.clear();
  sessions.inRun.clear();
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

test("the queue passes over a held Task and takes what was queued behind it", async () => {
  const w = ws();
  const first = task(w);
  const second = task(w);
  tasks.setTaskHold(first.id, true);
  queue.startLoop(w);
  try {
    // The loop's first poll finds the held Task first and moves past it.
    assert(await until(() => started.length === 1), "the queue started a Task");
    assert.equal(taskOf(started[0]), second.id, "the Task behind the held one was taken, not stalled behind it");
    assert.deepEqual(tasks.listAttemptsByTask(first.id), [], "nothing of the held Task was opened");

    // Its run ends with the completion promise, so the queue is free again.
    const at = pis.get(started[0]);
    await at.turn();
    await at.end(true);
    assert(await until(() => db.getTask(second.id).status === "completed"), "the run that carried the promise finished its Task");

    // The held Task is still nothing to run: several polls pass it by.
    await flush(5000);
    assert.deepEqual([...started], [started[0]], "the held Task was not taken");
    assert.deepEqual(tasks.listAttemptsByTask(first.id), [], "still no attempt of it");

    // Released: it is queue work again, and the loop's next item.
    tasks.setTaskHold(first.id, false);
    assert(await until(() => started.length === 2), "the released Task is taken up");
    assert.equal(taskOf(started[1]), first.id, "as the Task it always was in the queue");
    assert.equal(db.getTask(first.id).status, "running", "and it is being worked now");
  } finally {
    queue.stopLoop(w);
    await endRunning();
    await reset();
  }
});

test("a Task held after its run errored out is not run again while held", async () => {
  const w = ws();
  const only = task(w);
  queue.startLoop(w);
  try {
    assert(await until(() => started.length === 1), "the queue started the Task");
    const at = pis.get(started[0]);
    // Set aside while it works: the run itself is left to its end (stopping it is
    // the Stop control's, and the hold route unwinds a run), and what comes after
    // is decided by the flag.
    tasks.setTaskHold(only.id, true);
    await at.turn();
    await at.end(false);

    // An end without the promise: the Task goes back to pending with its run kept.
    const attempt = tasks.listAttemptsByTask(only.id)[0];
    assert(await until(() => db.getAttempt(attempt.id).status !== "running"), "the attempt is settled");
    assert.equal(db.getTask(only.id).status, "pending", "the errored Task is back on the queue");
    assert.equal(db.getTask(only.id).on_hold, 1, "and it is held there");

    // Held, so the loop does not run it again.
    await flush(5000);
    assert.deepEqual([...started], [started[0]], "no second attempt of a held Task");
    assert.equal(tasks.listAttemptsByTask(only.id).length, 1, "its one run stays its one run");
  } finally {
    queue.stopLoop(w);
    await endRunning();
    await reset();
  }
});

test("a Task put on hold while its start waits for the room is not released into it when the room frees", async () => {
  db.setSingleActiveSession(true);
  const w = ws();
  const holderTask = task(w);
  const heldTask = task(w);
  try {
    // The first Task holds the room; its run is going.
    execution.startTask(holderTask.id);
    assert(await until(() => started.length === 1), "the first Task's run is going");
    const holderPi = pis.get(started[0]);

    // The second's start reaches the room gate and waits its turn behind it,
    // the way any prompt does under the single-active setting.
    execution.startTask(heldTask.id);
    await flush(200);
    assert.equal(started.length, 1, "its start waits for the room rather than starting beside the run");

    // Set aside while it waits: the hold unwinds the queued start, and the
    // waiting request dies with the unwinding rather than living on in the room's queue.
    const held = await send(`/projects/anywhere/tasks/${heldTask.id}/hold`, "POST");
    assert.deepEqual([held.body.status, held.body.on_hold], ["stopped", 1], "the queued start is unwound like any other");

    // The first Task's end must not hand the room to it: a different Task's end
    // is exactly when the room queue would release what waits there.
    await holderPi.turn();
    await holderPi.end(true);
    assert(await until(() => db.getTask(holderTask.id).status === "completed"), "the holder finished its Task");
    await flush(5000);
    assert.equal(started.length, 1, "the room was not handed to the held Task's waiting start");
    assert.equal(tasks.listAttemptsByTask(heldTask.id).length, 1, "its one stopped start stays its one start");
  } finally {
    queue.stopLoop(w);
    db.setSingleActiveSession(false);
    await endRunning();
    await reset();
  }
});

test("a line typed into a held Task's chat opens no attempt of it", () => {
  const w = ws();
  const t = task(w);
  tasks.setTaskHold(t.id, true);
  const sid = randomUUID();
  db.createSession({ id: sid, title: t.title, workspace: w, executor: "host", kind: "task", auto_title: 0 });
  const { attempt } = tasks.startAttempt(t.id, sid);
  tasks.finishAttempt(attempt.id, "stopped");
  tasks.setTaskStatus(t.id, "stopped");

  // The chat is resumed: a message reached pi in a session this process never
  // started, which is what adoption reads back from the attempt row.
  const run = execution.adoptResumedRun(sid);
  try {
    assert.equal(tasks.listAttemptsByTask(t.id).length, 1, "no attempt of the held Task is opened by the resume");
    assert.equal(db.getTask(t.id).status, "stopped", "the hold keeps the Task where the hold left it");
    assert.equal(run?.watchOnly, true, "the chat is watched for its own end only");
  } finally {
    execution.abandonResumedRun(sid);
  }
});
