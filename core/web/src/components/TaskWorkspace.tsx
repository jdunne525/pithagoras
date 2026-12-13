import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type PointerEvent as ReactPointerEvent } from "react";
import { useNavigate } from "react-router-dom";
import { StatusDot, type TaskStatus } from "./StatusDot";
import { ThinkingBlock } from "./ChatActivity";
import { followPointer } from "../pointer-drag";
import { confirmDialog } from "./ConfirmDialog";
import { isEnter } from "../shortcuts";
import { t } from "../i18n";
import { api, type Task, type TaskAttempt } from "../api";
import { local } from "../safe-storage";
import { Markdown } from "./Markdown";
import { useSessionEvents } from "../use-session-events";
import { useFollowBottom } from "../use-follow-bottom";
import { TaskTranscript } from "./TaskTranscript";
import { LuArrowUp, LuCheck, LuChevronLeft, LuChevronRight, LuFileText, LuGripVertical, LuListChecks, LuPause, LuPen, LuPlay, LuPlus, LuReply, LuRotateCcw, LuSquare, LuTrash2, LuX } from "react-icons/lu";

/**
 * A task in the workspace is not a session: it has no events, so what a task
 * did is mocked here instead of fetched. Each task's history is built as a list
 * of attempts, and every attempt a short run of messages — a prompt, some
 * thinking, a tool call, an answer — so the whole thing reads like the chat it
 * stands in for. Nothing here touches the network.
 */

type MockKind = "user" | "assistant" | "thinking" | "tool";

interface MockMsg {
  id: string;
  kind: MockKind;
  /** For user and assistant messages: the words. For a tool: unused. */
  text?: string;
  /** For a thinking step: the reasoning shown when opened. */
  thinking?: string;
  /** For a tool call: what ran, and what it said. */
  tool?: { name: string; detail: string; output: string };
  /** When it happened, as a timestamp in milliseconds. */
  at: number;
}

interface MockTask {
  id: string;
  text: string;
  /** The full task description (the actual content). Shown when editing; the
      list shows `text`, which holds the title. */
  desc: string;
  status: TaskStatus;
  /** Set aside by hand: the queue passes over it, and its run is not started. */
  onHold: boolean;
  attempts: number;
  maxAttempts: number;
  startedAt?: string;
  failedAt?: string;
  completedAt?: string;
}

let nextId = 100;
const mid = () => `m${nextId++}`;

/**
 * A fixed seed from a string, so the same task always shows the same steps — a
 * task you come back to keeps reading the way you left it, rather than
 * reshuffling on every glance.
 */
const seedOf = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
};
const pick = <T,>(arr: readonly T[], key: string, i: number): T => arr[seedOf(`${key}:${i}`) % arr.length];

const THINKING = [
  "Reading the workspace and what was done before starting again.",
  "Planning the steps this attempt should take, one at a time.",
  "Deciding which tool fits the step still to do.",
  "Checking the last result before moving on.",
];
const TOOLS: { name: string; detail: string; output: string }[] = [
  { name: "read", detail: "src/index.ts", output: "export const pi = true;\n// the workspace entry point\n" },
  { name: "bash", detail: "grep -rn working src", output: "src/loop.ts:12:    // keep working until asked to stop\n" },
  { name: "edit", detail: "src/index.ts", output: "Updated the one line that was out of date." },
  { name: "find", detail: "*.md", output: "AGENTS.md\nREADME.md\nplans/spec.md" },
];
const ANSWERS = [
  "Noted — I will carry that through the rest of this attempt.",
  "That lines up with what I found. Moving on to the next step.",
  "Understood. Adjusting the plan to match.",
  "Got it — keeping that in mind as I go.",
];
/**
 * What a task looked like across its attempts: a prompt first, then a little
 * thinking, a tool call, and an answer, repeated per attempt. The final attempt
 * ends in the task's actual outcome, so a stopped or failed task reads as one.
 */
const seedMessages = (task: MockTask): MockMsg[][] => {
  const base = Math.max(0, new Date(task.startedAt ?? Date.now()).getTime() - 6 * 60_000);
  const attempts = Math.min(task.attempts, task.maxAttempts);
  const out: MockMsg[][] = [];
  for (let a = 0; a < attempts; a++) {
    const k = `${task.id}:${a}`;
    const at = (i: number) => base + a * 5 * 60_000 + i * 45_000;
    const attempt: MockMsg[] = [];
    if (a === 0) {
      attempt.push({ id: mid(), kind: "user", text: task.text, at: at(0) });
    }
    attempt.push({ id: mid(), kind: "thinking", thinking: pick(THINKING, k, 0), at: at(1) });
    attempt.push({
      id: mid(),
      kind: "tool",
      tool: { ...pick(TOOLS, k, a), output: pick([pick(TOOLS, k, a).output, "Done with that step."], k, a + 3) },
      at: at(2),
    });
    attempt.push({ id: mid(), kind: "assistant", text: pick(ANSWERS, k, a + 1), at: at(3) });
    // An attempt that ended, whether stopped or failed, leaves a short note.
    if (task.status === "stopped" || task.status === "failed") {
      attempt.push({
        id: mid(),
        kind: "assistant",
        text: task.status === "stopped" ? "Stopped here — the run was halted before finishing." : "Hit a problem and could not continue this time.",
        at: at(4),
      });
    }
    out.push(attempt);
  }
  return out;
};

/** A real Task row from the backend, mapped into the shape the queue needs.
    `text` here holds the title; `desc` the full description. The bottom panel
    still renders mock history, because execution is a later phase. Unbounded
    attempts map to Infinity so the "no attempts left" checks simply never fire. */
const mapTask = (row: Task): MockTask => ({
  id: row.id,
  text: row.title,
  desc: row.description,
  status: row.status,
  onHold: !!row.on_hold,
  attempts: row.attempts,
  maxAttempts: row.max_attempts ?? Infinity,
  startedAt: row.started_at ? normDate(row.started_at) : undefined,
  completedAt: row.completed_at ? normDate(row.completed_at) : undefined,
  failedAt:
    row.status === "failed" && row.completed_at ? normDate(row.completed_at) : undefined,
});
/** Server stores UTC as "YYYY-MM-DD HH:MM:SS"; parse it as that, not local. */
const normDate = (s: string): string => s.replace(" ", "T");

/** Compact accumulated runtime for the task row: space is tight on mobile, so
    show minutes and seconds (`3m 42s`) rather than the fuller `formatElapsed`
    form. Under a minute it drops to whole seconds so a just-started run still
    ticks visibly. */
const formatShortElapsed = (totalSeconds: number): string => {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s}s`;
  const mins = Math.floor(s / 60);
  if (mins < 60) return `${mins}m ${s % 60}s`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${Math.floor(mins % 60)}m`;
};

const TABS = ["actions", "completed"] as const;
type Tab = (typeof TABS)[number];

/** Called after any change to the queue, so the sidebar can keep its pending-count badge current. */
type OnTaskActivity = () => void;

/** Whether the viewport is under a mobile width. Used to hide the session
    transcript while the resume composer is open on phone screens, so the
    controls do not sit on top of the conversation. */
function useIsMobile(breakpoint = 768): boolean {
  const [mobile, setMobile] = useState(() =>
    typeof window !== "undefined" && window.matchMedia(`(max-width: ${breakpoint - 1}px`).matches,
  );
  useEffect(() => {
    const mql = window.matchMedia(`(min-width: ${breakpoint}px)`);
    // Invert: mql.matches means wide, which is not mobile.
    const read = () => setMobile(!mql.matches);
    read();
    mql.addEventListener("change", read);
    return () => mql.removeEventListener("change", read);
  }, [breakpoint]);
  return mobile;
}

export function TaskWorkspace({ projectName, onBack, onTaskActivity }: { projectName: string; onBack?: () => void; onTaskActivity?: OnTaskActivity }) {
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const [rows, setRows] = useState<MockTask[]>([]);
  const [tab, setTab] = useState<Tab>("actions");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [resumeText, setResumeText] = useState("");
  const [composerOpen, setComposerOpen] = useState(false);
  // Id of the task whose conversation is shown inline at the foot of the
  // workspace (opened from “View session”). `null` means the normal activity
  // transcript is showing. Keeping it inline — not a centered dialog — keeps
  // the session view in the same area used for the task list and never overlaps
  // the rest of the UI.
  const [viewingMockId, setViewingMockId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // The task description typed into “New task” but not submitted. Kept in
  // storage (see below) so leaving the page — to another project, a session,
  // anywhere — and coming back does not drop what was half written, the way it
  // would if this were only component state.
  const draftKey = useMemo(() => `pithagoras.task-draft.${projectName}`, [projectName]);
  const [draft, setDraft] = useState("");
  // On entering a project, restore what was left for it; remember every change
  // so a reload or a wander away keeps it. An empty draft is forgotten, not
  // stored as blank.
  useEffect(() => { setDraft(local.get(draftKey) ?? ""); }, [projectName, draftKey]);
  useEffect(() => {
    if (draft) local.set(draftKey, draft);
    else local.remove(draftKey);
  }, [draft, draftKey]);
  // Ids of Task rows whose rename input is open. Raised from each row so the
  // parent can hide the activity view while any task is being edited (see below).
  const [editingRows, setEditingRows] = useState<Set<string>>(new Set());
  const notifyEdit = (id: string, open: boolean) =>
    setEditingRows((prev) => {
      const next = new Set(prev);
      if (open) next.add(id); else next.delete(id);
      return next;
    });
  const [dragId, setDragId] = useState<string | null>(null);
  // Where a carried row would go while a finger is still holding it: the row it
  // lands beside and which edge of that row the line sits against. The row being
  // carried measures it (its finger hides the list), and the row beside it draws
  // the line, so the move can be seen before the finger lets go.
  const [dropAt, setDropAt] = useState<null | { id: string; at: "before" | "after" }>(null);
  const [error, setError] = useState<string | null>(null);
  // Whether this project's server-owned autonomous queue loop is running.
  // Read once on open (Phase 5); recovery after a restart is Phase 8.
  const [loopRunning, setLoopRunning] = useState(false);

  // Load this project's queue from the backend. Runs on open and again if the
  // project changes under us (e.g. navigating between projects).
  useEffect(() => {
    let cancelled = false;
    setRows([]);
    setError(null);
    api.listTasks(projectName)
      .then((tasks) => {
        if (cancelled) return;
        setRows(tasks.map(mapTask));
      })
      .catch(() => { if (!cancelled) setError("Could not load this project's tasks."); });
    return () => { cancelled = true; };
  }, [projectName]);

  // Read whether the queue loop is already running for this project, so the
  // Start/Stop control is honest on load rather than assuming stopped.
  useEffect(() => {
    let cancelled = false;
    api.queueStatus(projectName)
      .then((s) => { if (!cancelled) setLoopRunning(s.running); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [projectName]);

  // The open tab's own rows: Pending lists every not-yet-finished Task, Completed
  // every finished one. This is the one list the page works from — the rows shown,
  // the Task opened, and the session streamed below all come from here. Reading
  // the selection off the whole queue instead let a Task from the other tab drive
  // the bottom panel: opening the Completed tab left a still-pending Task's
  // session on screen (nothing on this tab had been picked), so a completed
  // Task's history read as another Task's.
  const tabRows = useMemo(
    () => rows.filter((x) => (tab === "actions" ? x.status !== "completed" : x.status === "completed")),
    [rows, tab],
  );

  // Open on the first Task this tab lists while nothing here is picked, so the
  // workspace does not open on nothing. A selection carried over from the other
  // tab is replaced with one of this tab's own rows, which is what keeps the
  // transcript below from showing a Task that is not even on screen.
  useEffect(() => {
    if (!tabRows.length) return;
    if (tabRows.some((x) => x.id === selectedId)) return;
    setSelectedId(tabRows[0].id);
  }, [tabRows]);

  const selected = useMemo(() => tabRows.find((x) => x.id === selectedId) ?? null, [tabRows, selectedId]);
  const viewedTask = useMemo(() => rows.find((x) => x.id === viewingMockId) ?? null, [rows, viewingMockId]);
  // The "View session" messages are seeded once per task and kept, rather than
  // rebuilt whenever the project list refreshes. They are cached by task id in a
  // ref, because the list is refreshed continuously while the queue runs, and
  // each refresh builds a fresh set of Task objects. Rebuilding would hand the
  // conversation scroller a new array (with new message ids) on every refresh,
  // making its follow-the-bottom effect re-run and every message re-mount —
  // which fights the auto-scroll. Keeping one stable array per task, the way the
  // main chat keeps its transcript stable, lets the scroller follow only when the
  // content really changes and never churns the messages out from under it.
  const viewMsgCache = useRef<Map<string, MockMsg[][]>>(new Map());
  const viewMsgs = useMemo(() => {
    if (!viewedTask) return [];
    const existing = viewMsgCache.current.get(viewedTask.id);
    if (existing) return existing;
    const msgs = seedMessages(viewedTask);
    viewMsgCache.current.set(viewedTask.id, msgs);
    return msgs;
  }, [viewedTask]);
  // A task row is being renamed, or a new one is being written. On a phone the
  // virtual keyboard leaves very little room, so while either is open we drop
  // the whole activity view below (see its guard) to give the edit area all the
  // vertical space available, with nothing obstructing it.

  // --- Phase 3: the bottom panel drives a real autonomous run. Each Task has
  // several attempts; this tracks them and renders the active one from its own
  // session, streamed live. A new attempt is created on Start (or Re-run,
  // which is Phase 5); stopping settles the current one and unwinds the run.
  const [attempts, setAttempts] = useState<TaskAttempt[]>([]);
  const [activeAttemptId, setActiveAttemptId] = useState<string | null>(null);
  const [loadingAttempts, setLoadingAttempts] = useState(false);

  const activeAttempt = useMemo(
    () => attempts.find((a) => a.id === activeAttemptId) ?? attempts.at(-1) ?? null,
    [attempts, activeAttemptId]
  );
  const activeSessionId = activeAttempt?.session_id ?? null;
  // Live events for the active session: replays history, then streams as it
  // runs. `running` here is whether the session is actively working, distinct
  // from the Task status but equal to it while a run is open.
  const { events, running: sessionRunning } = useSessionEvents(activeSessionId);
  // Keep this session's transcript pinned to its end while a run streams, using
  // the same follow-the-bottom logic the main chat does (see use-follow-bottom):
  // new tokens stay in view, and scrolling up to read is left alone instead of
  // snapping back. Without it the running view would fight with itself on every
  // stream tick, bouncing between the top and whatever the run had reached.
  const transcriptScroller = useFollowBottom<HTMLDivElement>();
  // Follow the transcript whenever its content changes, like the main chat does
  // (see Chat). Following starts on and stays until you scroll up to read; new
  // tokens then re-pin you to the end. Tied to the attempt's events and session,
  // so switching an attempt or a run ending settles without chasing content.
  useEffect(() => {
    transcriptScroller.follow();
  }, [events, activeSessionId]);

  // The Task whose attempts are currently loaded, tracked separately from
  // `selected` because the queue poller rebuilds `rows` (and thus `selected`) on
  // every tick without changing which Task is open. Comparing against this lets
  // us tell a genuine task switch apart from a stale re-render.
  const loadedTaskRef = useRef<string | null>(null);
  // Monotonic counter for in-flight attempt loads. Every switch bumps it, and a
  // fetched result only applies while its sequence still matches the current
  // value. Without this, out-of-order or late responses from a previously
  // selected Task could overwrite the view after it has already settled onto
  // the new one — leaving another Task's session showing, i.e. the “wrong /
  // last session” symptom. The synchronous reset above clears the panel into
  // loading; this guard guarantees nothing stale ever re-populates it.
  const loadSeqRef = useRef(0);
  useEffect(() => {
    if (!projectName) return;
    // Nothing of this tab is open (an empty tab, or a selection that left it):
    // drop whatever another tab's Task had loaded, so no foreign session is
    // left sitting in the panel.
    if (!selected) {
      if (loadedTaskRef.current !== null) {
        setActiveAttemptId(null);
        setAttempts([]);
        loadedTaskRef.current = null;
        ++loadSeqRef.current;
        setLoadingAttempts(false);
      }
      return;
    }
    if (loadedTaskRef.current !== selected.id) {
      setActiveAttemptId(null);
      setAttempts([]);
    }
    loadedTaskRef.current = selected.id;
    const mySeq = ++loadSeqRef.current;
    let cancelled = false;
    setLoadingAttempts(true);
    api.getTaskAttempts(projectName, selected.id)
      .then((list) => {
        if (cancelled || mySeq !== loadSeqRef.current) return;
        setAttempts(list);
        // Select the newest run so a Task with history opens on its latest attempt.
        const latest = [...list].sort((a, b) => a.attempt_number - b.attempt_number).at(-1);
        setActiveAttemptId(latest?.id ?? null);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingAttempts(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectName, selected?.id]);

  // When a run stops streaming, the backend has settled the attempt (a natural
  // end becomes failed; a stop becomes stopped) and reset the Task. Reconcile
  // our local copies so the status and chips stay honest without polling.
  useEffect(() => {
    if (!activeSessionId || sessionRunning || !selected || selected.status !== "running") return;
    // These answers arrive asynchronously and belong to the Task that was open
    // when the request went out. A Task picked while they were in flight must
    // not be filled with this Task's rows or attempts — that would put another
    // Task's session back on screen — so a result only lands while the same
    // Task is still the loaded one and no newer load has started.
    const taskId = selected.id;
    const mySeq = loadSeqRef.current;
    const settled = () => loadedTaskRef.current === taskId && mySeq === loadSeqRef.current;
    api.listTasks(projectName).then((tasks) => {
      if (settled()) setRows(tasks.map(mapTask));
    });
    api.getTaskAttempts(projectName, taskId).then((list) => {
      if (settled()) setAttempts(list);
    });
  }, [sessionRunning, activeSessionId]);

  // The loop drives Tasks on the server, so a Task can start (or finish) at any
  // moment the view never hears about directly. While the queue is running we
  // poll the list: apply the drift, and the moment the loop launches a Task we
  // make sure its fresh session is the one being followed — selecting it if it
  // is not already, or reloading its attempts if it is — so its transcript
  // streams live instead of appearing only once something else changes.
  const prevStatusesRef = useRef<Record<string, Task["status"]>>({});
  useEffect(() => {
    if (!loopRunning) return undefined;
    let cancelled = false;
    const refresh = () => {
      api.listTasks(projectName)
        .then((tasks) => {
          if (cancelled) return;
          const next = tasks.map(mapTask);
          const prev = prevStatusesRef.current;
          // A Task the loop just started: its status flipped from not-running.
          const launched = next.find((n) => n.status === "running" && prev[n.id] !== "running");
          setRows(next);
          prevStatusesRef.current = Object.fromEntries(next.map((n) => [n.id, n.status]));
          if (!launched) return;
          // The loop only runs Tasks that are not finished yet, so a launch
          // belongs to the Pending tab. While the Completed tab is open it must
          // not steal the view: the Task being read there is the one that stays
          // selected, and following a launch from the other tab is what put a
          // running Task's session under a completed Task's rows.
          const visible = tab === "actions" ? launched.status !== "completed" : launched.status === "completed";
          if (!visible) return;
          if (launched.id !== selectedId) {
            setSelectedId(launched.id);
          } else {
            // Already the selected Task but its attempt/session was not loaded
            // yet (it started while we were looking at it): load it now so the
            // session content begins streaming immediately.
            const mySeq = loadSeqRef.current;
            api.getTaskAttempts(projectName, launched.id)
              .then((list) => {
                // A late answer must not repopulate a view that has moved on.
                if (mySeq !== loadSeqRef.current) return;
                const latest = [...list].sort((a, b) => a.attempt_number - b.attempt_number).at(-1);
                // The attempt is only followed if it is in the list the panel
                // holds, so the list arrives with it: naming an attempt nothing
                // holds would fall back to another Task's last attempt.
                if (latest) {
                  setAttempts(list);
                  setActiveAttemptId(latest.id);
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    };
    refresh();
    const interval = setInterval(refresh, 1500);
    return () => { cancelled = true; clearInterval(interval); };
    // The tab is a dependency so the poll reads the open one: following a
    // launch is decided by the tab, and a poll left holding a stale tab would
    // follow a Task nothing on screen belongs to.
  }, [loopRunning, projectName, tab]);

  // The queue changed: tell the parent to re-read this project's pending count,
  // so the sidebar badge stays honest without the sidebar polling.
  const notifyActivity = () => onTaskActivity?.();

  const start = async (id: string) => {
    try {
      const { attempt } = await api.startTask(projectName, id);
      setAttempts((prev) => [...prev, attempt]);
      setActiveAttemptId(attempt.id);
      notifyActivity();
    } catch {
      setError("Could not start the task.");
    }
  };

  const stop = async () => {
    if (!selected) return;
    try {
      await api.stopTask(projectName, selected.id);
      notifyActivity();
    } catch {
      setError("Could not stop the task.");
    }
  };

  // Rerun (Phase 5): reset a task to pending WITHOUT starting it, so it drops
  // back onto the queue to be reordered and Run later. Keeps previous attempts
  // as history; it does not touch any session.
  const rerun = async (id: string) => {
    try {
      const updated = await api.rerunTask(projectName, id);
      setRows((prev) => prev.map((x) => (x.id === id ? mapTask(updated) : x)));
      notifyActivity();
    } catch {
      setError("Could not rerun the task.");
    }
  };

  // Mark a task complete no matter what state it is in now — pending, running,
  // failed, stopped or already done. This is “finished by hand”, so it does not
  // start or rerun anything and leaves prior attempts as history. A task that
  // was not yet completed simply leaves the Actions tab for the Completed one,
  // because the Pending view only ever lists non-completed Tasks.
  const markComplete = async (id: string) => {
    try {
      const updated = await api.completeTask(projectName, id);
      setRows((prev) => prev.map((x) => (x.id === id ? mapTask(updated) : x)));
      notifyActivity();
    } catch {
      setError("Could not mark the task complete.");
    }
  };

  // Put a Task on hold, or take it off. A held Task is not queue work at all:
  // the server's loop walks past it as though it were not in the list, and a run
  // going on it is unwound by the hold itself, so it settles stopped with its
  // attempt kept as history. Releasing it puts it back on the queue (pending,
  // unless it is already done), which is why one control does both.
  const toggleHold = async (id: string, held: boolean) => {
    try {
      const updated = held ? await api.holdTask(projectName, id) : await api.unholdTask(projectName, id);
      setRows((prev) => prev.map((x) => (x.id === id ? mapTask(updated) : x)));
      notifyActivity();
    } catch {
      setError(held ? "Could not put the task on hold." : "Could not take the task off hold.");
    }
  };

  // Project-level queue control (Phase 5): start/stop the server-owned loop for
  // this project only. This toggles automatic processing, not an individual task.
  const startQueue = async () => {
    try {
      await api.startQueue(projectName);
      setLoopRunning(true);
      notifyActivity();
    } catch {
      setError("Could not start the queue.");
    }
  };
  const stopQueue = async () => {
    try {
      await api.stopQueue(projectName);
      setLoopRunning(false);
      notifyActivity();
    } catch {
      setError("Could not stop the queue.");
    }
  };

  // Continuing an open conversation sends to the running session without
  // creating a new attempt: a normal message, not a new run.
  const sendResume = () => {
    const text = resumeText.trim();
    if (!text || !activeSessionId) return;
    api.prompt(activeSessionId, text).catch(() => setError("Could not send the message."));
    setResumeText("");
    // Keep the composer open so a follow-up can be sent in the same breath.
  };

  const addTask = useCallback(async (prompt: string) => {
    const text = prompt.trim();
    if (!text) return;
    try {
      const created = await api.createTask(projectName, text);
      setRows((prev) => [...prev, mapTask(created)]);
      setTab("actions");
      notifyActivity();
    } catch {
      setError("Could not create the task.");
    }
    setAdding(false);
    setDraft("");
  }, [projectName]);

  // Follow up (as CodeLoop does on its tasks page): open the same “New task”
  // dialog used to create one, but pre-fill the box with the chosen task so a
  // related task can be sent at once. The original prompt is wrapped in the
  // exact heading + body CodeLoop uses for a follow-up, so the user can edit it
  // before creating. Nothing runs until they submit.
  const startFollowUp = useCallback((task: MockTask) => {
    const base = (task.desc || task.text).trim();
    if (!base) return;
    setSelectedId(task.id);
    setTab("actions");
    setDraft(`

---

This is a follow-up to a task recently worked on. Please consult the git history to get context of the changes made.

=== Original Prompt ===
${base}

---
`);
    setAdding(true);
  }, []);

  // Reorder one task relative to an anchor, then persist the new order to the
  // server, which owns the queue. `position` decides whether the dragged task
  // lands just before or just after the anchor. Computing the index fresh from
  // the array without the dragged row keeps both sides correct no matter which
  // direction the drag went — this is the one primitive both the native desktop
  // drop and the hand-rolled touch drag call, so they always agree.
  const moveTask = useCallback(
    (draggedId: string, anchorId: string | null, position: "before" | "after") => {
      if (!anchorId || anchorId === draggedId) return;
      const key = `${draggedId}|${anchorId}|${position}`;
      if (key === lastMoveRef.current) return;
      lastMoveRef.current = key;
      setRows((prev) => {
        const without = prev.filter((x) => x.id !== draggedId);
        const anchorIdx = without.findIndex((x) => x.id === anchorId);
        if (anchorIdx < 0) return prev;
        const insertAt = position === "before" ? anchorIdx : anchorIdx + 1;
        const next: MockTask[] = [...without];
        // Move the dragged row into place. It was removed above, so rebuild it
        // fresh at the target slot without touching any existing task object.
        next.splice(Math.min(insertAt, next.length), 0, { ...without[anchorIdx], id: draggedId });
        void api.setTaskOrder(projectName, next.map((x) => x.id));
        return next;
      });
    },
    [projectName]
  );

  // Guard against redundant repeats. On touch, one continuous finger drag emits
  // many pointermove events before the row leaves its slot. Without a guard the
  // same move is replayed against freshly-updated state and the row oscillates
  // back to where it started, leaving the order unchanged. Remember the last
  // (from -> to) pair and skip identical repeats until the next distinct move.
  const lastMoveRef = useRef<null | string>(null);

  // Edit a task's content. The edit box writes the full description (what the
  // agent actually works on), not just the name. No title is sent: like creating
  // a task, the server re-names it from the first line of the new description,
  // clipped the same way. The returned row gives back that fresh name to show.
  const rename = useCallback(async (id: string, description: string) => {
    const text = description.trim();
    if (!text) return;
    try {
      const updated = await api.editTask(projectName, id, { description: text });
      setRows((prev) =>
        prev.map((x) => (x.id === id ? { ...x, text: updated.title, desc: updated.description } : x)),
      );
    } catch {
      setError("Could not save the change.");
    }
  }, [projectName]);

  const remove = async (task: MockTask) => {
    if (!(await confirmDialog({ title: t("Delete \"{name}\"?", { name: task.text }), message: t("It is gone from this list forever."), confirmLabel: t("Delete"), danger: true }))) return;
    try {
      await api.deleteTask(projectName, task.id);
      setRows((prev) => prev.filter((x) => x.id !== task.id));
      if (selectedId === task.id) setSelectedId(null);
      notifyActivity();
    } catch {
      setError("Could not delete the task.");
    }
  };

  // Continuing a session drives the agent — Phase 3. The composer stays, but
  // sending does nothing until it is wired up.


  // One list filtered by the open tab. The Pending ("Actions") tab shows every
  // non-completed Task; Completed shows every finished one. Pending is defined
  // purely by status — matching how the server counts pending tasks for the
  // sidebar badge — so it never lingers with completed Tasks: navigating away
  // and back cannot resurrect them, and nothing stays stuck once it is done.
  // This is the same list the selection above is read off, so the rows shown
  // and the session streamed below can never disagree about which Task is open.
  const actions = tabRows;

  // Badge counts for each tab, computed independently of the open tab so they
  // stay correct no matter where the user is. Pending lists every
  // non-completed Task; Completed lists every finished Task.
  const pendingCount = rows.filter((x) => x.status !== "completed").length;
  const completedCount = rows.filter((x) => x.status === "completed").length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-canvas">
      {/* The task list sits above the conversation. Section A is a flex item
            (so it never overlaps the title row below) yet capped to roughly
            three tasks: the list scrolls internally instead of stretching to
            fill the page, and the conversation below keeps its room. */}
      <div className="flex min-h-0 flex-1 flex-col border-b border-line max-h-[15rem]">
        {/* The header row carries everything at a glance: the breadcrumb on the left,
            the queue control and the add action pushed to the right. On narrow screens
            the two sides wrap instead of overlapping the project name. */}
        <div className="flex flex-wrap items-center gap-2 justify-between px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            <button
              onClick={onBack ?? (() => navigate("/projects"))}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-fg-subtle hover:text-fg"
              title={t("Back to projects")}
              aria-label={t("Back to projects")}
            >
              <LuChevronLeft className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t("Back to projects")}</span>
            </button>
            <LuListChecks className="h-4 w-4 shrink-0 text-accent" />
            <div className="min-w-0">
              <span className="hidden md:inline text-sm font-semibold text-fg">{t("Tasks")}</span>
              <span className="ml-1 hidden md:inline truncate text-xs text-fg-faint">{projectName}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              onClick={loopRunning ? stopQueue : startQueue}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-sm font-medium transition ${
                loopRunning
                  ? "border-warn/40 bg-warn/10 text-warn hover:bg-warn/20"
                  : "border-line bg-raised text-fg-subtle hover:text-fg hover:bg-fg/5"
              }`}
              aria-label={loopRunning ? t("Stop queue") : t("Start queue")}
              title={loopRunning ? t("Stop the autonomous queue") : t("Start the autonomous queue")}
            >
              <StatusDot taskStatus={loopRunning ? "running" : "stopped"} bare />
              {loopRunning ? t("Stop queue") : t("Start queue")}
            </button>
            <button
              onClick={() => setAdding(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-2.5 py-1 text-sm font-medium text-white transition hover:bg-accent/90"
            >
              <LuPlus className="h-3.5 w-3.5" />
              {t("New task")}
            </button>
            {/* These buttons live at the very top of the page, on the same row as
                the hamburger menu and the word "Tasks" (see App.tsx), not here
                beside the queue controls. Kept out of this group on purpose. */}
          </div>
        </div>

        {/* Tabs sit on a line beneath the header, the open one dropping down into the list.
            The counts stay so you can see how many are queued versus finished. */}
        <div className="flex items-center px-3 pb-2">
          <div className="flex border-b border-line">
            {TABS.map((label) => {
              // Count what each tab shows, independent of the open tab so the
              // badges never drift: Pending lists non-completed Tasks,
              // Completed lists every finished one.
              const n = label === "actions" ? pendingCount : completedCount;
              return (
                <button
                  key={label}
                  onClick={() => setTab(label)}
                  aria-current={tab === label}
                  className={`flex items-center gap-1.5 border-b -mb-px pb-2 px-3 text-sm font-medium transition ${
                    tab === label
                      ? "border-accent text-fg"
                      : "border-transparent text-fg-subtle hover:text-fg"
                  }`}
                >
                  {t(label === "actions" ? "Pending" : "Completed")}
                  <span className="text-[10px] tabular-nums text-fg-faint">{n}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          {error ? (
            <p className="py-4 text-center text-xs text-warn">{error}</p>
          ) : rows.length === 0 && !adding ? (
            <EmptyState primary />
          ) : (
            <ul className="space-y-0.5 pt-0.5">
              {adding && (
                <li className="mb-1 rounded-xl border border-line bg-raised p-2">
                  <textarea
                    autoFocus
                    rows={3}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => isEnter(e) && (e.ctrlKey || e.metaKey) && draft.trim() && addTask(draft.trim())}
                    placeholder={t("Write what you want done")}
                    aria-label={t("Write what you want done")}
                    className="w-full rounded-md border border-line bg-surface px-2 py-1 text-sm leading-relaxed outline-none placeholder:text-fg-faint focus:border-accent"
                  />
                  <div className="mt-1 flex justify-end gap-1.5">
                    <button onClick={() => { setAdding(false); setDraft(""); }} className="rounded px-2.5 py-1 text-xs text-fg-subtle hover:bg-fg/5">
                      {t("Cancel")}
                    </button>
                    <button
                      onClick={() => { if (draft.trim()) addTask(draft.trim()); }}
                      disabled={!draft.trim()}
                      className="rounded bg-accent px-2.5 py-1 text-xs text-white disabled:opacity-40"
                    >
                      {t("Create task")}
                    </button>
                  </div>
                </li>
              )}
              {actions.map((task) => (
                <TaskRow
                  key={task.id}
                  task={task}
                  selected={selectedId === task.id}
                  dragging={dragId === task.id}
                  dropBefore={dropAt !== null && dropAt.at === "before" && dropAt.id === task.id}
                  dropAfter={dropAt !== null && dropAt.at === "after" && dropAt.id === task.id}
                  // Selecting a task only opens it: never move between tabs just because a
                  // row was picked, or clicking a finished task in Completed would jump home.
                  onSelect={() => {
                    setSelectedId(task.id);
                    setComposerOpen(false);
                    // Picking another task leaves any inline session view, since
                    // that view belongs to the task it was opened for.
                    if (viewingMockId && viewingMockId !== task.id) setViewingMockId(null);
                  }}
                  onMove={moveTask}
                  onDropLine={(anchorId, at) =>
                    setDropAt(anchorId && at ? { id: anchorId, at } : null)
                  }
                  onDragStart={() => { setDragId(task.id); lastMoveRef.current = null; }}
                  onDragEnd={() => { setDragId(null); lastMoveRef.current = null; }}
                  onOpenSession={() => {
                    setSelectedId(task.id);
                    setComposerOpen(false);
                    setViewingMockId(task.id);
                  }}
                  onStart={() => task.status === "running" ? stop() : start(task.id)}
                  onRerun={() => rerun(task.id)}
                  onComplete={() => markComplete(task.id)}
                  // A finished Task has nothing to set aside, and it is not on
                  // the tab where this control is: the hold control stays off it
                  // so the flag is only ever shown where it can also be released.
                  onHold={task.status === "completed" ? undefined : () => toggleHold(task.id, !task.onHold)}
                  onRename={(title) => rename(task.id, title)}
                  onFollowUp={() => startFollowUp(task)}
                  onRemove={() => remove(task)}
                  onEditStateChange={(open) => notifyEdit(task.id, open)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* The conversation sits below the list and fills whatever vertical room
            is left between the list above and the Reply bar below, so the
            Reply bar stays pinned to the foot of the workspace rather than
            floating mid-screen with a gap underneath it. The transcript inside
            scrolls on its own, so a long history (many attempts) never pushes
            the Reply bar off the bottom — whether it shows normal activity or a
            completed task's "View session". While a task is being created or
            edited, though, drop this whole view (header and transcript both)
            so the edit area keeps every pixel left on a small screen. */}
      {!adding && editingRows.size === 0 ? (
      <div className="flex min-h-0 flex-1 shrink-0 flex-col">
        {!selected ? (
          <EmptyState />
        ) : (
          <>
            <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
              <StatusDot taskStatus={selected.status} bare />
              <p className="min-w-0 flex-1 truncate text-sm text-fg">{selected.text}</p>
              {selected.attempts > 0 && (
                <span className="shrink-0 hidden items-center gap-1 rounded-full bg-fg/5 px-2 py-0.5 text-[11px] text-fg-subtle sm:inline-flex" title={t("{attempts} attempts, up to {max}", { attempts: selected.attempts, max: selected.maxAttempts })}>
                  <LuRotateCcw className="h-3 w-3" />
                  {selected.attempts}/{selected.maxAttempts}
                </span>
              )}
              {/* Held: said beside the title as well as on the row, so the Task
                  opened below the list cannot read as ordinary queue work. On a
                  narrow screen the row above already says it, so this gives the
                  controls the room instead. */}
              {selected.onHold ? (
                <span
                  className="shrink-0 hidden items-center gap-1 rounded-full bg-fg/5 px-2 py-0.5 text-[11px] text-fg-muted sm:inline-flex"
                  title={t("The queue passes over this task")}
                >
                  <LuPause aria-hidden className="h-3 w-3" />
                  {t("On hold")}
                </span>
              ) : null}
              <RunControls
                task={selected}
                onStart={() => selected.status === "running" ? stop() : start(selected.id)}
                onRerun={() => rerun(selected.id)}
                onComplete={() => markComplete(selected.id)}
                onHold={selected.status === "completed" ? undefined : () => toggleHold(selected.id, !selected.onHold)}
              />
            </div>

            {/* The conversation fills what is left of the page, pinned just
                above the Reply bar below. It renders one attempt's real
                transcript, streamed from its session. Its bottom sits flush
                against the Reply bar whichever view is showing. */}
            <div className="flex min-h-0 flex-1 flex-col">
              {loadingAttempts ? (
                <div className="flex flex-1 items-center justify-center py-16">
                  <span className="text-fg-muted">{t("Loading history…")}</span>
                </div>
              ) : viewedTask ? (
                // The session view renders inline in this bottom panel, in the
                // same area the activity normally uses, instead of a centered
                // dialog that would overlap the whole workspace. Its bottom sits
                // pinned just above the Reply bar.
                <div className="flex min-h-0 flex-1 flex-col">
                  <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
                    <LuFileText className="h-4 w-4 shrink-0 text-accent" aria-hidden />
                    <p className="min-w-0 flex-1 truncate text-sm text-fg">{t("Session")}</p>
                    <button
                      type="button"
                      onClick={() => setViewingMockId(null)}
                      className="rounded-lg p-1.5 text-fg-subtle transition hover:bg-fg/10 hover:text-fg"
                      aria-label={t("Back to activity")}
                      title={t("Back to activity")}
                    >
                      <LuX className="h-4 w-4" />
                    </button>
                  </div>
                  <Conversation messages={viewMsgs} running={viewedTask.status === "running"} />
                </div>
              ) : (
                <div {...transcriptScroller.attach} onScroll={transcriptScroller.onScroll} onWheel={transcriptScroller.onWheel} onPointerDown={transcriptScroller.hold} onKeyDown={transcriptScroller.hold} className="min-h-0 flex-1 overflow-y-auto">
                  {activeSessionId && !(composerOpen && isMobile) ? (
                    <TaskTranscript sessionId={activeSessionId} events={events} running={sessionRunning} />
                  ) : composerOpen && isMobile ? (
                    // While editing on a phone the transcript is hidden so the
                    // composer's controls never overlap the session text.
                    <div className="pointer-events-none" />
                  ) : (
                    <div className="flex h-full items-center justify-center py-16">
                      <span className="text-fg-muted">{t("This run has no activity yet.")}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* The Reply bar is pinned to the bottom of the view, wherever a
                session exists — not only while it runs, as before. It opens a
                note to send into the session and continue the run; the stop
                icon to its right halts it, using the same square as the chat
                page. The history above settles onto it rather than filling the
                whole panel. */}
            {activeSessionId && (
              <ResumeComposer
                open={composerOpen}
                value={resumeText}
                onChange={setResumeText}
                onSend={sendResume}
                onClose={() => { setComposerOpen(false); setResumeText(""); }}
                canSend={resumeText.trim().length > 0}
                onOpen={() => setComposerOpen(true)}
                running={selected.status === "running"}
                onStop={stop}
              />
            )}
          </>
        )}
      </div>
      ) : null}

    </div>
  );
}

/** The Rerun control, shown alongside the Stop button in the session header,
    so both places present the same buttons for the same states.

    * Rerun only resets a Task to pending without starting it, so it can be
      reordered and run later via the project's Start queue button. It does not
      touch an existing attempt's history.

    * Hold is the pause beside it: the Task is set aside, so the queue walks
      past it, and the same button releases it again.

    There is intentionally no play/run (triangle) button here: Tasks are started
    by running the project's autonomous queue, never by a per-task triangle. The
    play mark on a held Task is that release, not a start — the Task goes back
    onto the queue and the project's queue takes it in its own order. */
function RunControls({ task, onStart, onRerun, onComplete, onHold }: { task: MockTask; onStart: () => void; onRerun?: () => void; onComplete?: () => void; onHold?: () => void }) {
  // Rerun is offered to every Task that has settled — failed, stopped or
  // completed — and to no others: a pending Task is already back on the queue
  // with nothing to reset, and a running one is refused by the server.
  //
  // The attempt count is deliberately NOT part of this gate. `attempts` is the
  // spent budget, which the server clears every time a Task returns to pending
  // (the queue's own retry path does exactly that), so a stopped Task can
  // honestly read 0 attempts while still holding its history as attempts. Gating
  // the control on that count hid it on such a Task, leaving a stopped Task with
  // no way back onto the queue.
  const canRerun = !!onRerun && ["failed", "stopped", "completed"].includes(task.status);
  return (
    <div className="inline-flex items-center gap-0.5">
      {task.status === "running" ? (
        <ActionBtn title={t("Stop")} onClick={onStart} aria-label={t("Stop")}>
          <span className="h-3 w-3 rounded-sm bg-current" />
        </ActionBtn>
      ) : null}
      {canRerun ? (
        <ActionBtn title={t("Re-run task")} onClick={onRerun} aria-label={t("Re-run task")}>
          <LuRotateCcw className="h-3.5 w-3.5" />
        </ActionBtn>
      ) : null}
      {/* Hold, in both directions: pause to set the Task aside, play to let it
          back into the queue. Offered wherever the Task is not finished — the
          two places it is drawn agree, so a Task never reads held somewhere
          the flag cannot be cleared. */}
      {onHold ? (
        task.onHold ? (
          <ActionBtn title={t("Take off hold")} onClick={onHold} aria-label={t("Take off hold")}>
            <LuPlay className="h-3.5 w-3.5" />
          </ActionBtn>
        ) : (
          <ActionBtn title={t("Put on hold")} onClick={onHold} aria-label={t("Put on hold")}>
            <LuPause className="h-3.5 w-3.5" />
          </ActionBtn>
        )
      ) : null}
      {/* Mark complete is available for every task that is not already done,
          no matter what state it is in — pending, running, failed or stopped. */}
      {onComplete && task.status !== "completed" ? (
        <ActionBtn title={t("Mark completed")} onClick={onComplete} aria-label={t("Mark completed")}>
          <LuCheck className="h-3.5 w-3.5" />
        </ActionBtn>
      ) : null}
    </div>
  );
}

function TaskRow({
  task,
  selected,
  dragging,
  dropBefore,
  dropAfter,
  onSelect,
  onMove,
  onDropLine,
  onDragStart,
  onDragEnd,
  onOpenSession,
  onStart,
  onRerun,
  onComplete,
  onHold,
  onRename,
  onFollowUp,
  onRemove,
  onEditStateChange,
}: {
  task: MockTask;
  selected: boolean;
  dragging: boolean;
  onSelect: () => void;
  onMove: (draggedId: string, anchorId: string | null, position: "before" | "after") => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  /** Where a row being carried by a finger would go: the row beside it, and
      which edge of it the line sits against. Reported by the row being carried,
      which draws the line on the row beside it — a finger hides the list. */
  onDropLine: (anchorId: string | null, at: "before" | "after" | null) => void;
  /** Which edge of this row a carried row would land against, if any. */
  dropBefore?: boolean;
  dropAfter?: boolean;
  onOpenSession: () => void;
  onStart: () => void;
  onRerun?: () => void;
  onComplete?: () => void;
  /** Set this Task aside, or release it. Absent when there is nothing to hold:
      a finished Task is already past the queue. */
  onHold?: () => void;
  onRename?: (title: string) => void;
  /** Open the “New task” dialog pre-filled as a follow-up to this task. */
  onFollowUp?: () => void;
  onRemove: () => void;
  /** Called when the rename input opens or closes, so the parent can hide the
      activity view while a task is being edited on a small screen. */
  onEditStateChange?: (open: boolean) => void;
}) {
  // Editing is local to the row: opening an input replaces the title with the
  // full description, Ctrl/Cmd+Enter (or blur) saves it server-side, Escape or
  // leaving cancels. The saved description re-names the task from its first line
  // (see rename), so the name keeps matching the content.
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(task.desc);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    onEditStateChange?.(editing);
  }, [editing]);
  useEffect(() => {
    if (editing) {
      setValue(task.desc);
      const id = setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 0);
      return () => clearTimeout(id);
    }
  }, [editing, task.desc]);

  const commit = () => {
    const text = value.trim();
    setEditing(false);
    if (text && onRename) onRename(text);
  };
  const cancel = () => {
    setValue(task.desc);
    setEditing(false);
  };

  // While the task runs, tick once a second so the row's accumulated runtime
  // stays live; otherwise leave the clock untouched. A re-render alone would
  // not update the ticking time, so this drives it.
  const [clock, setClock] = useState(0);
  useEffect(() => {
    if (task.status !== "running") return;
    const id = setInterval(() => setClock((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [task.status]);

  // Accumulated execution time since the task started, shown only while running.
  // Kept off the status line for finished tasks, where no runtime applies.
  const elapsedText = useMemo(() => {
    if (task.status !== "running" || !task.startedAt) return "";
    const start = new Date(task.startedAt).getTime();
    return formatShortElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)));
  }, [task.status, task.startedAt, clock]);

  // ---- Reorder by dragging -------------------------------------------------
  // The grip beside a row is the handle, and it is the handle alone: it carries
  // `touch-none`, so the browser never takes a press on it into a scroll of the
  // list, and the pointer is captured the moment the press lands (see
  // followPointer), which is what keeps the moves arriving on a phone. A press
  // anywhere else on the row is left to the browser, because it has to be: the
  // list scrolls on a phone, and a row that swallows every press cannot also
  // be grabbed. This mirrors the sidebar's folder reorder (see FolderTree),
  // which works on a phone exactly this way. A mouse keeps driving the native
  // `draggable` above; this hand-followed path is for touch and pen, which have
  // no drag of their own to give.
  //
  // The press counts as a drag once the finger has moved past a small slop, so
  // tapping the grip does nothing at all, and a swipe sideways that never
  // changed the row's slot moves nothing. Where the finger lets go decides the
  // slot: the rows now above it are counted, and the task is moved through the
  // same anchor primitive the desktop drop uses, so both agree. While the finger
  // is still held the same measurement is reported to the row beside it, which
  // draws a line where the carried row would go — a finger hides the list it is
  // moving things through, so the move has to be seen before it is let go.
  const DRAG_SLOP_PX = 8;
  const rowRef = useRef<HTMLLIElement>(null);

  // Where a pointer's y would drop this row among the rows as drawn: which row
  // it lands beside, which side of it, and the slot itself, so letting go in the
  // row's own band can be seen to move nothing.
  const slot = (y: number) => {
    const rows: { el: Element; id: string }[] = [];
    for (const el of Array.from(rowRef.current?.parentElement?.children ?? [])) {
      const id = el.getAttribute("data-task-id");
      if (id) rows.push({ el, id });
    }
    const rest = rows.filter((r) => r.id !== task.id);
    if (rest.length === 0) return null;
    const here = rows.findIndex((r) => r.el === rowRef.current);
    const to = rest.filter((r) => {
      const b = r.el.getBoundingClientRect();
      return b.top + b.height / 2 < y;
    }).length;
    const append = to >= rest.length;
    const anchor = rest[append ? rest.length - 1 : to];
    if (!anchor) return null;
    const position: "before" | "after" = append ? "after" : "before";
    return { to, here, anchorId: anchor.id, position };
  };

  const carry = (e: ReactPointerEvent<HTMLButtonElement>) => {
    // Desktop mice drive the native draggable above; touch and pen use this.
    if (e.pointerType === "mouse" || e.button !== 0) return;
    // Refuse the browser its own gesture for this press: without this a touch
    // that starts on the grip is taken into a pan of the list, no further
    // pointermove ever comes, and the reorder never fires.
    e.preventDefault();
    const from = e.clientY;
    let y = from;
    let carried = false;
    // The line as last drawn, so a finger that stays in one band does not keep
    // asking for the same line again.
    let shown = "";
    followPointer(
      e,
      (ev) => {
        if (!carried) {
          if (Math.abs(ev.clientY - from) < DRAG_SLOP_PX) return;
          carried = true;
          onDragStart();
        }
        y = ev.clientY;
        const s = slot(y);
        const at = s && s.to !== s.here ? s : null;
        const key = at ? `${at.anchorId}|${at.position}` : "";
        if (key === shown) return;
        shown = key;
        onDropLine(at ? at.anchorId : null, at?.position ?? null);
      },
      (cancelled) => {
        if (!carried) return;
        onDropLine(null, null);
        onDragEnd();
        // The browser took the pointer over, or the row went away mid-drag and
        // its capture with it: nothing was carried, so nothing moves.
        if (cancelled) return;
        const s = slot(y);
        // Let go where it was: nothing moved, and the order is left as it is.
        if (!s || s.to === s.here) return;
        onMove(task.id, s.anchorId, s.position);
      },
    );
  };

  return (
    <li
      ref={rowRef}
      data-task-id={task.id}
      draggable
      onDragStart={(e) => { onDragStart(); e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", task.id); }}
      onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }}
      onDrop={(e) => {
        e.preventDefault();
        const from = e.dataTransfer.getData("text/plain");
        if (!from || from === task.id) return;
        // Drop on the lower half of the row -> land after it; otherwise before.
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const below = e.clientY >= rect.top + rect.height / 2;
        onMove(from, task.id, below ? "after" : "before");
      }}
      onDragEnd={onDragEnd}
      className={`group relative flex items-end gap-2 rounded-xl border px-2.5 py-1.5 transition ${dragging ? "opacity-50" : ""} ${task.onHold ? "border-dashed" : ""} ${selected ? "border-accent/60 bg-accent/5" : "border-line bg-raised/40"}`}
    >
      {/* Where a row carried by a finger would go: a line against the edge of
          this row that it would land beside, drawn by the row beside the one
          being carried, because the finger hides the list it moves through. */}
      {dropBefore || dropAfter ? (
        <div
          aria-hidden
          className={`task-drop pointer-events-none absolute left-0 h-0.5 w-full rounded-full bg-accent ${dropBefore ? "-top-0.5" : "-bottom-0.5"}`}
        />
      ) : null}
      <button
        type="button"
        aria-label={t("Drag to reorder")}
        title={t("Drag to reorder")}
        onPointerDown={carry}
        className="shrink-0 self-stretch -my-1.5 rounded-md cursor-grab touch-none active:cursor-grabbing inline-flex items-center justify-center p-0.5 text-fg-faint opacity-0 transition-opacity hover:text-fg-muted group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 [@media(hover:none)]:w-8 [@media(hover:none)]:bg-fg/5"
      >
        <LuGripVertical className="h-3.5 w-3.5" />
      </button>
      <StatusDot taskStatus={task.status} bare />
      <div className="min-w-0 flex-1">
        {editing ? (
          <textarea
            ref={inputRef}
            rows={3}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (isEnter(e) && (e.ctrlKey || e.metaKey)) { e.preventDefault(); commit(); } else if (e.key === "Escape") { e.preventDefault(); cancel(); } }}
            onBlur={commit}
            aria-label={t("Edit task")}
            className="w-full rounded-md border border-line bg-surface px-2 py-1 text-sm leading-relaxed text-fg outline-none focus:border-accent"
          />
        ) : (
          <button onClick={onSelect} draggable={false} className="min-w-0 w-full flex flex-col justify-center text-left select-none">
            {/* A flex column wrapper fills the field width so it can clip its children
                instead of sizing to the long prompt text, which would spill past
                the frame edge on narrow screens. */}
            {/* First row: just the prompt, never wrapped and clipped horizontally if
                it is longer than the field. */}
            <p className="min-w-0 truncate text-sm text-fg">{task.text}</p>
            {/* Second row: a single line of status, plus the accumulated runtime
                only while running. A single truncate keeps the whole line from
                spilling past the field's edge on narrow screens. */}
            <p className="min-w-0 mt-0.5 flex items-center gap-x-2 truncate text-[11px] text-fg-faint">
              {elapsedText && <span className="tabular-nums">{elapsedText}</span>}
              {/* Held: that is what the row says about it, in place of the state
                  words, because "waiting to start" over a Task the queue passes
                  over would say the opposite of what is true. */}
              {task.onHold ? (
                <span className="text-fg-muted">{t("On hold")}</span>
              ) : (
                <>
                  {task.status === "running" && <span className="working-text">{t("Working")}</span>}
                  {task.status === "failed" && task.attempts < task.maxAttempts && <span>{t("Failed — run again")}</span>}
                  {task.status === "stopped" && <span>{t("Stopped")}</span>}
                  {task.status === "pending" && <span>{t("Waiting to start")}</span>}
                  {task.status === "completed" && <span>{t("Completed")}</span>}
                </>
              )}
              {task.status !== "completed" && task.attempts >= task.maxAttempts && <span className="text-warn">{t("No attempts left")}</span>}
            </p>
          </button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1 opacity-0 transition focus-within:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100">
        {onFollowUp && (
          <ActionBtn title={t("Follow up")} onClick={onFollowUp} aria-label={t("Follow up")}>
            <LuReply className="h-3.5 w-3.5" />
          </ActionBtn>
        )}
        {/* No play/run button here: tasks are started by running the project's queue, not by a per-task triangle. */}
        <RunControls task={task} onStart={onStart} onRerun={onRerun} onHold={onHold} />
        {onRename && !editing && (
          <ActionBtn title={t("Edit task")} onClick={() => setEditing(true)} aria-label={t("Edit task")}>
            <LuPen className="h-3.5 w-3.5" />
          </ActionBtn>
        )}
        <ActionBtn title={t("Delete task")} onClick={onRemove} aria-label={t("Delete task")}>
          <LuTrash2 className="h-3.5 w-3.5" />
        </ActionBtn>
      </div>
    </li>
  );
}

const ActionBtn = ({ children, onClick, title }: { children: ReactNode; onClick: () => void; title: string }) => (
  <button onClick={onClick} title={title} aria-label={title} className="rounded p-1.5 text-fg-subtle hover:text-accent">
    {children}
  </button>
);

function EmptyState({ primary = false }: { primary?: boolean }) {
  return (
    <div className={`flex flex-1 items-center justify-center ${primary ? "py-8" : "py-16"}`}>
      {primary ? (
        <div className="max-w-md text-center">
          <p className="text-sm text-fg-subtle">{t("No tasks yet.")}</p>
          <p className="mt-1 text-xs text-fg-faint">{t("Add one to see its history below.")}</p>
          <p className="mt-3 leading-relaxed text-xs text-fg-faint">{t("Tasks are prompts that Pithagoras works on until they're completed. Failed attempts are automatically retried with fresh context like a Ralph Wiggum loop, and each project can provide additional instructions that are included with every prompt.")}</p>
        </div>
      ) : (
        <div className="text-center">
          <LuListChecks className="mx-auto mb-3 h-8 w-8 text-fg-faint" />
          <p className="text-sm text-fg-subtle">{t("Pick a task above")}</p>
          <p className="mt-1 text-xs text-fg-faint">{t("Its history shows here, like a chat — every attempt in one scroll.")}</p>
        </div>
      )}
    </div>
  );
}

/** The conversation: every attempt laid out in one scrolling view, each attempt
    marked so the attempts read as attempts rather than one long run. */
function Conversation({ messages, running }: { messages: MockMsg[][]; running: boolean }) {
  // Same follow-the-bottom behaviour as the live transcript and the main chat:
  // a still-running mock settles to its end, and a finished one just stays put.
  const scroller = useFollowBottom<HTMLDivElement>();
  useEffect(() => {
    scroller.follow();
  }, [messages]);
  return (
    <div {...scroller.attach} onScroll={scroller.onScroll} onWheel={scroller.onWheel} onPointerDown={scroller.hold} onKeyDown={scroller.hold} className="flex-1 overflow-y-auto px-3 py-3">
      <div className="mx-auto w-full max-w-3xl space-y-3">
        {messages.length === 0 ? (
          <p className="py-10 text-center text-sm text-fg-subtle">{t("Not started yet.")}</p>
        ) : (
          messages.map((attempt, i) => (
            <Fragment key={i}>
              {i > 0 && <AttemptDivider n={i + 1} />}
              {attempt.map((item) => (
                <MessageItem key={item.id} item={item} running={running} />
              ))}
            </Fragment>
          ))
        )}
        {running && <StatusIndicator />}
      </div>
    </div>
  );
}

function AttemptDivider({ n }: { n: number }) {
  return (
    <div className="flex items-center gap-3 py-0.5">
      <div className="flex-1 h-px bg-line" />
      <span className="text-[10px] font-semibold uppercase tracking-wider text-fg-faint">{t("Attempt {n}", { n })}</span>
      <div className="flex-1 h-px bg-line" />
    </div>
  );
}

function MessageItem({ item, running }: { item: MockMsg; running: boolean }) {
  if (item.kind === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[80%] rounded-2xl rounded-br-md bg-accent/10 px-3 py-1.5 text-sm text-fg ring-1 ring-inset ring-accent/15 whitespace-pre-wrap">
          {item.text}
        </div>
      </div>
    );
  }
  if (item.kind === "thinking") {
    return <ThinkingBlock thinking={item.thinking ?? ""} streaming={running} since={item.at} until={item.at + 3000} />;
  }
  if (item.kind === "tool") {
    return <ToolPanel tool={item.tool!} running={running} />;
  }
  // assistant
  return (
    <div className="max-w-[90%]">
      <div className="text-sm leading-relaxed text-fg">
        <Markdown parseIncompleteMarkdown>{item.text ?? ""}</Markdown>
      </div>
    </div>
  );
}

/** A tool call, styled like the chat's: a header you can open to see what ran
    and what it said. Kept simple rather than pulling in the full session model. */
function ToolPanel({ tool, running }: { tool: { name: string; detail: string; output: string }; running: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`chat-tool ${open ? "is-open" : ""}`}>
      <button type="button" className="chat-tool-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className="chat-tool-icon" aria-hidden><LuChevronRight className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} /></span>
        <span className="chat-tool-name">{tool.name}</span>
        {tool.detail && <span className="chat-tool-detail" title={tool.detail}>{tool.detail}</span>}
        {running && <span className="chat-faint">{t("Running")}</span>}
      </button>
      <Collapse open={open}>
        <div className="chat-tool-body">
          <div className="chat-tool-label">{t("Output")}</div>
          <pre className="chat-tool-output">{tool.output}</pre>
        </div>
      </Collapse>
    </div>
  );
}

function Collapse({ open, children }: { open: boolean; children: ReactNode }) {
  if (!open) return null;
  return <div>{children}</div>;
}

/** The little status pill under a conversation that is still going. */
function StatusIndicator() {
  return (
    <div className="flex items-center gap-2 px-3 py-2 text-xs text-fg-subtle">
      <StatusDot taskStatus="running" bare />
      <span className="working-text">{t("Working")}</span>
    </div>
  );
}

/**
 * The composer at the foot of a conversation. Closed by default: a single
 * button says you can continue. Opened, it becomes a text entry like a normal
 * chat — send keeps it open so the conversation goes on.
 */
function ResumeComposer({
  open,
  value,
  onChange,
  onSend,
  onClose,
  canSend,
  onOpen,
  running,
  onStop,
}: {
  open: boolean;
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  onClose: () => void;
  canSend: boolean;
  onOpen: () => void;
  /** Whether the session is currently running, which is when the stop is meaningful. */
  running: boolean;
  onStop: () => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  if (!open) {
    // Pinned to the foot of the view. The label says "Reply"; the stop square
    // to its right halts the run — the same icon and style as the chat page.
    // It is inert unless a run is actually going, mirroring the header's own
    // stop, but stays visible so the control is where it is expected.
    return (
      <div className="border-t border-line bg-surface">
        <div className="mx-auto flex w-full max-w-3xl items-center gap-2 px-3 py-2.5">
          <button
            type="button"
            onClick={onOpen}
            className="flex-1 text-left rounded-xl border border-line bg-raised/60 px-3 py-2 text-sm text-fg transition hover:bg-fg/5"
          >
            {t("Reply")}
          </button>
          <button
            type="button"
            onClick={onStop}
            disabled={!running}
            aria-label={t("Stop generation")}
            title={t("Stop generation (Esc)")}
            className={`prompt-action prompt-stop ${running ? "" : "pointer-events-none opacity-40"}`}
          >
            <LuSquare aria-hidden className="h-4 w-4" fill="currentColor" />
          </button>
        </div>
      </div>
    );
  }
  return (
    <form
      onSubmit={(e) => { e.preventDefault(); onSend(); }}
      className="border-t border-line bg-surface"
    >
      <div className="mx-auto w-full max-w-3xl px-3 py-2.5">
        <textarea
          ref={box}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => isEnter(e) && !e.shiftKey && canSend && onSend()}
          placeholder={t("Continue this session…")}
          aria-label={t("Message")}
          className="prompt-input"
          rows={2}
          autoFocus
        />
        <div className="mt-1.5 flex items-center justify-between">
          <button type="button" onClick={onClose} aria-label={t("Close")} title={t("Close")} className="prompt-action">
            <LuX className="h-4 w-4" />
          </button>
          <button
            type="submit"
            disabled={!canSend}
            aria-label={t("Send message")}
            title={t("Send message")}
            className="prompt-action prompt-send"
          >
            <LuArrowUp className="h-5 w-5" />
          </button>
        </div>
      </div>
    </form>
  );
}
