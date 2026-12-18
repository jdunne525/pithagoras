import { createHash } from "node:crypto";
import { LiveEvents } from "./live-events.js";
import type { Timings } from "./llama-progress.js";
import { toolCallEnded, toolCallsCutOff, toolCallStarted } from "./tool-debug.js";
import { ModelErrors, plainFailure, carryWaitForModelError, toolCallWrittenAsText } from "./model-errors.js";
import { markCompactionResume } from "./ntfy.js";
import { EventEmitter } from "node:events";
import { hasPrimary, lower, type PersonRow, type Role } from "./people.js";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { agentHome } from "./agent-home.js";
import { agentAt } from "./agents.js";
import { HEARTBEAT_ROLE } from "./pi/heartbeat-names.js";
import path from "node:path";
import type { Draft, LoadError, PiClient, PiTool, PromptTaken } from "./pi/types.js";
import { effectiveOff, exceptionsFor, heldOffUnshown, toolEnabled, toolSource } from "./tool-policy.js";
import { scriptedMark } from "./tool-layers.js";
import { unlisted } from "./mcp-offer.js";
import { projectOf } from "./workspaces.js";
import { findServerBuiltin, picturesRefused, runBuiltin } from "./pi/builtins.js";
import { dropMessage, SessionEditError, userTexts, type Scope } from "./pi/session-edit.js";
import { AUDIO_MESSAGE_PREFIX } from "./pi/voice-first.js";
import { isDialog, showsDialogs } from "./pi/ui-requests.js";
import { ASK_QUESTION_TOOL, asksQuestions, describeAnswers, readAnswers, type Answers, type Question } from "./pi/ask-question.js";
import { CODEMODE_TOOL } from "./pi/codemode.js";
import { CHAT_QUESTION, CHAT_QUESTION_END, holdAnswers, openChatQuestion, openChatQuestions, takeHeldAnswers, type ChatQuestion, type QuestionOutcome } from "./questions.js";
import { flaggedResult, forgetTaint, sessionTainted, taintSession } from "./pi/guard.js";
import { cappedNotice } from "./pi/context-budget.js";
import { neutralise } from "./channels/framing.js";
import { textOf } from "./pi/entries.js";
import { removeSessionFiles } from "./session-files.js";
import { briefLines, briefRoot } from "./task-brief.js";
import { dropImages, forLog, forPi, loadImages, removeImages, storedIn, type Attached } from "./prompt-images.js";
import { BACKGROUND_SUPPORTED, listJobs, startedWhen, type BackgroundJob } from "./background.js";
import { forgetSession as forgetLlamaProxy } from "./llama-progress.js";
import { chatEvent, chatLife, extensionHolds, serversSettled, setChatBridge } from "./extension-host.js";
import { forTranscript } from "./stored-event.js";
import { buildExecutor, type Executor } from "./executors/index.js";
import { EXECUTOR_KIND } from "./executor-kind.js";
import { describeToolCall } from "./tool-summary.js";
import { withFiles } from "./output-files.js";
import { shownFiles, type ShownFile } from "./file-outputs.js";
import { baseDir, readPicture } from "./workspace-files.js";
import { readVideo } from "./video-files.js";
import {
  appendEvent,
  deleteEvent,
  deleteEventsAfter,
  deleteEventsBetween,
  dropVersion,
  dropVersionsAt,
  atomically,
  deleteEventSeqs,
  saveVersion,
  takeVersion,
  findVersion,
  bumpReloads,
  type MessageVersion,
  versionSeqs,
  getSession,
  latestSeq,
  restoreEvents,
  notePromptQueued,
  sentMessage,
  sentMessages,
  hasAnswer,
  chatSaid,
  modeOf,
  modeHoldsCodemode,
  parseToolsOff,
  unsettledMessages,
  unansweredCommands,
  chatModel,
  keepChatModel,
  getSettings,
  markOrphanedSessionsInterrupted,
  openDetachedSubagents,
  openSubagentsIn,
  sessionTools,
  setSessionTools,
  toolDefaultsForSession,
  agentHomes,
  agentIdOf,
  type AgentHome,
  routineOf,
  remembered,
  rememberTools,
  knownTools,
  recordAudit,
  shownTools,
  mcpCatalogueFor,
  mcpView,
  withdrawnMcpTools,
  type McpView,
  browserAllowlist,
  routineExemptions,
  updateSession,
  singleActiveSessionEnabled,
  type EventRow,
  type SessionRow,
  anySessionRunning,
  onChannel,
  dialogHost,
  isTaskRunChat,
  lazyMarks,
  lazyToolNames,
  lazySetLabels,
  childSessions,
  deleteSession,
  lastRunEvents,
  flaggedEvents,
  trustedResults,
  compactionStops,
  compactionStopModel,
  noteCompactionStop,
  noteCompactionStopShape,
  compactionStopShape,
  COMPACT_STOP_SUMMARY_ROOM,
  COMPACT_STOP_NO_ROOM,
  chatsWithCompactionOffByChoice,
  COMPACT_STOP_NOTICE,
  clearCompactionStops,
  seedCompactionStopsFromNotices,
  noteCompactionPlan,
  compactionPlanFor,
  chatFixedPart,
  noteChatFixedPart,
  modelFixedPart,
  noteModelFixedPart,
} from "./db.js";
import { readModelsJson } from "./providers.js";
import {
  readCompactionSettings,
  writeCompactionSettings,
  writeCompactionModelRoom,
  effectiveCompactionTokens,
  roomOwnership,
  modelRoomMayBeSized,
} from "./pi-settings.js";
import {
  carriedSummaryOf,
  COMPACT_SHORT_SUMMARY,
  COMPACT_NO_ROOM_NOTICE,
  CONTEXT_AT_WALL_PERCENT,
  roomRefused,
  COMPACT_ROOM_REFUSED,
  planForModel,
  planRoom,
  roomShapeFor,
  roomFaultFor,
  summaryRanOutOfRoom,
  nextDocumentFitsFor,
  landedRoomOf,
  compactionRoomWonFor,
  fixedPartOf,
  PI_MODEL_ANSWER_DEFAULT,
  PI_MODEL_WINDOW_DEFAULT,
  type CompactionPlan,
  type RoomShape,
  type RoomFault,
} from "./compaction-ladder.js";
import { newChildChat, newPackageChat, type ChatAnswer, type ChildRun } from "./child-chats.js";

/**
 * Thinking markers that escape into the answer.
 *
 * A reasoning model sometimes closes a thought inside the text it means to say,
 * and a stray </think> then travels to whoever is reading — a chat window, a
 * Telegram message. Stripped where the text leaves the portal rather than in
 * the stored events, so the record of what the model actually produced stays
 * intact.
 */
export const stripThinkingMarkers = (text: string): string =>
  text.replace(/<\/?think(ing)?>/gi, "").trim();

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/**
 * What of pi's file a version keeps: what follows the start it shares with
 * the file put in its place — the conversation cut back, or the version
 * switched to — and a hash of that start to check it by. That start is what
 * the chat goes on from while this version is away; pi adds to the end of
 * it. Not what the cut alone would leave: pi writes its settings into a
 * conversation it opens again, before what it is sent, and those belong to
 * this version, not the one it goes back onto. Every version keeping the
 * whole file was megabytes per retry on a long chat, and could not tell
 * whether what it went back onto was still there.
 */
export function keptFile(original: string | undefined, cut: string | undefined): Pick<MessageVersion, "file" | "filePrefix" | "prefixHash"> {
  if (original === undefined) return { file: null, filePrefix: null, prefixHash: null };
  let at = 0;
  const most = Math.min(original.length, cut?.length ?? 0);
  while (at < most && original.charCodeAt(at) === cut!.charCodeAt(at)) at++;
  // Not between the halves of a character outside the basic plane — an emoji
  // edited to another — which stored alone would come back as U+FFFD.
  if (at > 0 && original.charCodeAt(at - 1) >= 0xd800 && original.charCodeAt(at - 1) <= 0xdbff) at--;
  return { file: original.slice(at), filePrefix: at, prefixHash: sha(original.slice(0, at)) };
}

/**
 * pi's file as a version had it, made from the file there is now: its start,
 * if it is the one the version went on from, and the rest the version kept.
 * Undefined where there was no file then and is none now. Refused where the
 * start is not the same — the file replaced, or never there when the version
 * was kept — rather than showing one conversation while the agent has another.
 */
function fileFor(v: MessageVersion, now: string | undefined): string | undefined {
  const gone = () =>
    new SessionEditError("unsupported", "The agent's record of this chat has changed since that version was kept, so it cannot be brought back.");
  if (v.filePrefix === null) {
    if (now !== undefined) throw gone();
    return undefined;
  }
  if (now === undefined || now.length < v.filePrefix || sha(now.slice(0, v.filePrefix)) !== v.prefixHash) throw gone();
  return now.slice(0, v.filePrefix) + (v.file ?? "");
}

/** Writes pi's file beside it, then renames it over, so a crash mid-write leaves the old one rather than half of each. */
function rewrite(file: string, text: string): void {
  const tmp = `${file}.edit`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

const SESSION_ROOT = path.resolve(process.env.SESSION_DIR || "./data/sessions");
/** Where a container's pi finds a session's folder: see ContainerExecutor. */
const CONTAINER_SESSION_DIR = "/sessions/";
/** What can go with a message besides its text. */
export interface PromptOptions {
  voice?: boolean;
  /** Pictures, already checked and kept: see prompt-images.ts. */
  images?: Attached[];
  /** Mid-run, go into the run that is going instead of waiting for it to end. */
  steer?: boolean;
  /**
   * This is the portal's own line carrying an unfinished turn on — after a
   * compaction that caught the run mid-turn, or after a run the model cut
   * itself off on. Recorded with it, so the chat can show it as the portal
   * speaking for the work rather than as the person saying the same sentence
   * again.
   */
  resume?: ResumeKind;
  /**
   * Told the seq of the transcript line that records the message, and whether it waits for a run that is going,
   * as soon as it is recorded: a caller that waits for what happens to this message (runChild) cannot tell it from
   * another with the same words by reading the transcript. Not told for a command, which has no such line.
   */
  onRecorded?: (seq: number, queued: boolean) => void;
}

/**
 * What a portal resume of ours carries on: the compaction's turn, a cut-off answer, a
 * turn that ended having written nothing anyone can read, an answer that wrote its tool
 * call as markup, or an answer that failed with the model or engine not there to write it
 * (see `noteSilentEnd`).
 */
export type ResumeKind = "compaction" | "cut-off" | "silent" | "model-error" | "tool-text";

/** A message sent into a run, until pi takes it in: see SessionManager.waiting. */
interface Waiting {
  seq: number;
  message: string;
  /** How many pictures went with it, to tell apart messages with the same words. */
  images: number;
  /** Being handed to pi right now; settles once pi has queued it or refused it. */
  handing?: Promise<void>;
  /** In pi's queue, so pi's settling of the run means it was taken in. */
  inPi?: boolean;
  /**
   * Where pi queued it and the words it queued, when the client can say: what
   * the agent is handed, a template expanded and an input handler's rewrite
   * applied. See takeIn.
   */
  queuedAs?: Queued;
  /**
   * What its portal_prompt said, carried by the event that places it: a page
   * that loads only the end of a long chat may not have the prompt itself.
   */
  prompt: Record<string, unknown>;
}

/** A message in pi's queue: see PromptTaken. */
type Queued = Omit<Extract<PromptTaken, { outcome: "queued" }>, "outcome">;

/** pi's queue, lane by lane, as its last queue_update had it. */
type PiQueue = Record<Queued["lane"], string[]>;

/** Its words as pi has them, without the note a spoken turn carries. */
const unspoken = (text: string) => (text.startsWith(AUDIO_MESSAGE_PREFIX) ? text.slice(AUDIO_MESSAGE_PREFIX.length) : text);

/** What a page drops when a message is taken out: see deleteEventsBetween. */
type Removed = { from: number; to: number | null; also?: number[]; kept?: number[] };

/** Pictures sent with messages, a folder per chat: see prompt-images.ts. */
const IMAGE_ROOT = path.resolve(process.env.DATA_DIR || "./data", "images");

/**
 * An extension's failure, said with its package's name rather than a path:
 * pi names the file, or "command:<name>" for a command that threw.
 */
export function extensionFailure(where: unknown, error: unknown): string {
  const path = String(where ?? "");
  const command = /^command:(.+)$/.exec(path)?.[1];
  // An inline extension, the portal's own or what a server half adds to a chat's pi, is named by pi as <inline:name>.
  const who = command ? `/${command}` : (/node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1] ?? /^<inline:(.+)>$/.exec(path)?.[1] ?? extensionName(path) ?? "An extension");
  return `${who} failed: ${String(error ?? "no reason given").trim()}`;
}

/**
 * An extension outside a package, by its file: "my-ext" for extensions/my-ext.ts,
 * and the folder's name for one whose file is only its entry point, such as
 * extensions/my-ext/index.ts or my-ext/dist/index.js.
 */
function extensionName(path: string): string | undefined {
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (!/\.[cm]?[jt]s$/.test(parts.at(-1) ?? "")) return undefined;
  let name = parts.pop()!.replace(/\.[cm]?[jt]s$/, "");
  while (/^(index|main|extension|dist|src|lib|build)$/.test(name) && parts.length) name = parts.pop()!;
  return name || undefined;
}

/**
 * The name a slash command is run by, as pi reads it: everything after the
 * slash up to the first space. "deploy.prod" for "/deploy.prod --now".
 */
export function commandName(text: string): string | undefined {
  const t = text.trim();
  if (!t.startsWith("/")) return undefined;
  const space = t.indexOf(" ");
  return (space === -1 ? t.slice(1) : t.slice(1, space)) || undefined;
}

/**
 * A command's failure, said as it ends, so that a channel that sent it hears
 * it once, and not as well as the page's own report of the send failing.
 */
export class CommandFailed extends Error {}

/** Text without the colour and cursor codes a terminal would act on, as the chat's stripAnsi. */
function plain(text: unknown): string {
  return String(text ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim();
}

/**
 * A conversation with the agent may manage routines: one reached through a channel or the Agent page, and a chat
 * that works in an agent's own home (the "+" in the sidebar), which is the same conversation stored as a task. A
 * task in a repository or a project has no business rescheduling anything, and a routine run is excluded, since a
 * routine that can create routines can build a chain unwatched.
 */
const hasRoutineTools = (session: SessionRow) =>
  session.kind === "agent" || (session.kind === "task" && agentAt(session.workspace) !== undefined);

/**
 * Whether the conversation gets the ask_question tool: see asksQuestions. Never in a chat nobody attends
 * (child-chats.ts), and never in a Task's run: an autonomous Task works from what its prompt gives it and decides
 * the rest for itself (task-execution.ts), with nobody at its page to answer. A child a Task's run made has none
 * either: its dialogs would go to that run's page (see isTaskRunChat).
 */
const canAsk = (session: SessionRow) => {
  const host = dialogHost(session);
  return !session.unattended && !isTaskRunChat(session) && asksQuestions({ kind: host.kind, role: session.role }, onChannel(host));
};

/**
 * Whether somebody is there to answer a dialog an extension opens in the conversation, and a question the guard puts
 * (see showsDialogs). A child chat's go where its parent's would (dialogHost); a chat nobody attends has nobody.
 */
const hasDialogs = (session: SessionRow) => !session.unattended && showsDialogs(dialogHost(session), onChannel(dialogHost(session)));

/**
 * The chat's own switches turning the code tool off where its mode switches it on (modeHoldsCodemode): refused. With a
 * `code`, so that the page says it in its own language.
 */
export class CodemodeHeld extends Error {
  readonly code = "codemode-held";
  constructor() {
    super("This chat's mode works through the code tool, so it stays on: start a chat in Standard mode to work without it.");
  }
}

/**
 * A command sent to pi and not yet answered. `inRun`: sent into a run, whose
 * next start is not the command's doing.
 */
type InHand = { seq: number; name: string; said: number; inRun: boolean; error?: string };

/** The extension UI requests a person sees in the chat: a line, a dialog, a view, the box filled. */
const SHOWN = new Set(["notify", "select", "confirm", "input", "editor", "custom", "setEditorText", "set_editor_text"]);

/**
 * Events that must not be persisted.
 *
 * Beyond noise, extension dialogs are strictly live: a stored
 * extension_ui_request would be replayed to every future reader, so reloading
 * the page reopened a dialog whose extension had long since stopped waiting.
 */
const EPHEMERAL_EVENTS = new Set([
  "queue_update",
  "extension_ui_request",
  "extension_ui_cancel",
  // Prefill progress: a hundred rows per long prompt, and meaningless once the
  // answer has arrived. Delivered to whoever is watching, never stored.
  "portal_prefill",
  // A model being loaded before the prompt can be read: news only while it lasts.
  "portal_model",
  // A subagent's reply as it streams; its finished messages are stored.
  "portal_subagent_live",
  // Tells a page which stretch of its transcript is gone. Stored, it would be
  // replayed to a reader who never saw what it refers to.
  "portal_removed",
  // Pages load the chat again: see reloadPages. A page that missed it hears it from the count.
  "portal_reload",
  // The versions of a chat's messages, which a stream also starts with.
  "portal_versions",
  // What an extension says to its browser half: the two keep their own state, and a page that opens later asks.
  "portal_extension_ui",
]);

/** How long a chat's pi may go unused before it is let go: see startReaper. */
const IDLE_STOP_MS = 20 * 60_000;

/** How far apart a job's start and its chat's tool call may be, and still be the call's: see startedBy. */
const JOB_CLOCK_SLACK_MS = 500;
/** How many tool calls a chat remembers the time of: a chat that has made more has forgotten its oldest. */
const CALL_WINDOWS_KEPT = 5000;

/** What a channel's ask hands pi, once it is its turn: the words, and pictures already checked and kept. */
export type PreparedPrompt = { message: string; images?: Attached[]; onAccepted?: () => void };

/** A picture or a clip a call gave the person, read from the chat's folder for a channel to send on. */
export interface SentFile {
  /** Base64. */
  data: string;
  mimeType: string;
  /** Its file name in the chat's folder. */
  name: string;
  title?: string;
}
type AskMessage = string | (() => PreparedPrompt);

interface LiveSession {
  client: PiClient;
  executor: Executor;
}

/**
 * This chat's model as pi keys its compaction numbers: "provider/model", the same key
 * its `compaction.modelOverrides` are written under. Empty when a pi cannot say what it
 * is running (a container's, an older one), which is a chat only the plain numbers
 * answer. One expression for the key, since a wrong one reads a room for another model.
 */
const modelKeyOfState = (state: unknown): string => {
  const model = (state as any)?.model;
  return model?.provider && model.id ? `${model.provider}/${model.id}` : "";
};

/**
 * What happens when a message starts a run in a chat this server did not start.
 *
 * The autonomous Task execution module hands these to the chat path (see
 * `setTaskRunBridge`): a chat made for a Task carries that Task in the database,
 * not in this manager's memory, so a chat resumed after a restart belongs to a
 * Task the running server has never heard of. The chat path says only that a line
 * reached pi, or did not; what a Task is, and what its end means, stays in that
 * module.
 *
 * Empty until it is wired: a server that never loads the execution module — a
 * test of the chat path alone — runs ordinary chats with nothing to take over.
 */
let taskRunAdopt: (sessionId: string) => void = () => {};
let taskRunRelease: (sessionId: string) => void = () => {};

export function setTaskRunBridge(
  bridge: { adopt: (sessionId: string) => void; release: (sessionId: string) => void },
): void {
  taskRunAdopt = bridge.adopt;
  taskRunRelease = bridge.release;
}

/**
 * Owns every running pi process.
 *
 * The important property: a run is tied to this manager, not to any HTTP
 * request. Once a prompt is accepted the browser can disappear — output keeps
 * streaming into the event log, and a later reconnect replays it.
 */
class SessionManager extends EventEmitter {
  private live = new Map<string, LiveSession>();
  private stopping = new WeakSet<PiClient>();
  /** The pis being let go, by chat: a new one is not started beside the old one's shutdown. */
  private releasing = new Map<string, Promise<void>>();
  /**
   * Chats being deleted: from `discard` to the end of the delete. Letting a pi
   * go takes as long as its extensions need, and a message that comes in
   * meanwhile — another tab, a channel — finds the row and would start a new pi
   * for a chat that is about to be gone, to run the message in its folder.
   */
  private discarding = new Set<string>();
  private stream = new LiveEvents(appendEvent);
  /** Model failures pi has not recovered from: see model-errors.ts. */
  private modelErrors = new ModelErrors();

  /**
   * What a page that attaches is shown beyond the stored events: the message being written, the dialogs
   * (confirm, select, input, editor) an extension is waiting on, and the agent's questions still open.
   * Dialogs are live events and never stored, so without this a reload or a visit to another chat lost the
   * dialog. A question is stored, and sent again here for a page that loads only the end of a long chat,
   * which may not reach back to where it was asked: the page draws each question once.
   */
  liveSnapshot(sessionId: string) {
    const dialogs = (this.live.get(sessionId)?.client.openDialogRequests?.() ?? [])
      .filter((req) => req.method !== "questions")
      .map((req) => this.stream.ephemeral(sessionId, "extension_ui_request", req));
    const questions = this.openQuestions(sessionId).map((q) => this.stream.ephemeral(sessionId, CHAT_QUESTION, q));
    return [...this.stream.snapshot(sessionId), ...dialogs, ...questions];
  }

  /**
   * The agent's questions in a chat that are still open. One nobody waits on any more, whose wait is up, ends
   * here: its timer went with the portal that asked it.
   */
  openQuestions(sessionId: string): ChatQuestion[] {
    const now = Date.now();
    return openChatQuestions(sessionId).filter((q) => {
      if (q.until === undefined || q.until > now || this.waitedOn(sessionId, q.id)) return true;
      this.endQuestion(sessionId, q.id, "expired");
      return false;
    });
  }

  /**
   * Whether the chat waits on a person: a dialog of an extension's, or a question of the agent's, is still open. Said
   * of a child chat in the chat list, whose own page nobody may have open (see toApi in server.ts). It only reads: a
   * question whose wait is up, and that no run waits on, does not count, but is left for the page to end when it is
   * opened (openQuestions), since a poll of the list must not write.
   */
  waitsOnPerson(sessionId: string): boolean {
    if ((this.live.get(sessionId)?.client.openDialogRequests?.() ?? []).length > 0) return true;
    const now = Date.now();
    return openChatQuestions(sessionId).some((q) => q.until === undefined || q.until > now || this.waitedOn(sessionId, q.id));
  }

  /** Whether the run that asked a question is still waiting for its answer. */
  private waitedOn(sessionId: string, id: string): boolean {
    return (this.live.get(sessionId)?.client.openDialogRequests?.() ?? []).some((req) => req.id === id);
  }

  /** A question's record: how it ended, and the answers when it was answered. See questions.ts. */
  private endQuestion(sessionId: string, id: string, outcome: QuestionOutcome, answers?: Answers): void {
    this.record(sessionId, CHAT_QUESTION_END, { of: id, outcome, ...(answers ? { answers } : {}) });
  }
  /** In-flight ask() per session, so messages in one chat are answered in turn. */
  private asking = new Map<string, Promise<string>>();
  /**
   * Who sent the message being handled, per session.
   *
   * Per message rather than per session because a group conversation has many
   * senders: the guard asks this at tool-call time so capability follows whoever
   * is actually speaking, not whoever spoke first.
   */
  private speaker = new Map<string, PersonRow>();

  /**
   * Touches nothing outside itself: anything that imports this module builds
   * the manager, a test the agent runs from inside a chat among them, with the
   * portal's DATA_DIR and SESSION_DIR in its environment. Each session's folder
   * is made when its pi starts.
   */
  constructor() {
    super();
    this.setMaxListeners(0);
  }

  /**
   * Requests to initiate or send a message, held back because one session is
   * already active under the single-active setting. Each waits for the run it
   * is behind to stop for good — compaction and its auto-resume included — then
   * the next is released, one at a time. See prompt() and processQueue().
   */
  private singleActiveQueue: { sessionId: string; message: string; options?: PromptOptions }[] = [];

  /**
   * Sessions that have passed the single-active gate but whose run has not yet
   * landed in `inRun` — the moment pi starts, `agent_start` moves them out of
   * here and into `inRun`. This closes the gap two fresh prompts could otherwise
   * slip through: both read "room free" between the gate check and the first
   * await that starts pi, so both begin. While a session is claimed it counts as
   * active, so only one can ever be between the gate and `inRun` at once.
   */
  private singleActiveClaiming = new Set<string>();

  /**
   * Whether any session is still busy — running, compacting, mid-turn in a
   * compaction that will resume, waiting in the gap before that resume lands,
   * or claimed at the gate but not yet started — so the single-active setting
   * knows one is already holding the room. Only free when none of these hold.
   */
  private isActive(sessionId: string): boolean {
    return (
      this.inRun.has(sessionId) ||
      this.compacting.has(sessionId) ||
      this.compactionInterruptedRun.has(sessionId) ||
      this.compactionResumePending.has(sessionId) ||
      this.cutOffResumePending.has(sessionId) ||
      this.singleActiveClaiming.has(sessionId)
    );
  }

  /**
   * Whatever is holding the room, under the single-active setting: any active
   * session other than the one asked for, else nowhere. Only one thing of any
   * kind may touch the engine, so this counts every kind — an interactive chat,
   * an autonomous Task, a routine — none gets a pass. Re-queuing a request
   * aimed at the busy one would loop, so the target is skipped.
   */
  private blockedBy(sessionId: string): string | null {
    for (const id of this.live.keys()) {
      if (id === sessionId) continue;
      if (!this.isActive(id)) continue;
      return id;
    }
    return null;
  }

  /**
   * Release the next held request, if the room is free. One at a time:
   * starting one makes it the active session, so the rest wait for it to stop,
   * exactly as they waited for the last. Stays put while the requested session
   * is itself still busy, or another holds the room — going ahead there would
   * start two at once, which is what the setting exists to prevent.
   */
  private async processQueue(): Promise<void> {
    while (this.singleActiveQueue.length) {
      if (!singleActiveSessionEnabled()) {
        this.singleActiveQueue = [];
        return;
      }
      const next = this.singleActiveQueue[0];
      if (next && (this.isActive(next.sessionId) || this.blockedBy(next.sessionId))) return;
      this.singleActiveQueue.shift();
      void this.prompt(next.sessionId, next.message, next.options).catch((e) => {
        // Re-blocked before it could go: still queued, nothing lost.
        if (e instanceof PromptQueuedForSingleActive) return;
        console.error(`[portal] a queued single-active message failed: ${String(e)}`);
      });
      return;
    }
  }

  /**
   * Chats left running by the previous server, marked interrupted.
   *
   * Called by the server on startup, before any pi is launched, rather than by
   * the constructor. Done on construction, a test run from inside a chat marked
   * the very chat running it as interrupted — which took away its Stop button
   * while it was still waiting on the command. Only a run that died with the
   * previous server is marked, so an interrupted chat has nothing running.
   *
   * Returns the conversations on a channel it cut off — a run that was going,
   * or a message that never reached the agent — whose people have not heard
   * that: the channel acknowledged their messages, and will not send them again.
   */
  recoverOrphans(): string[] {
    const orphaned = markOrphanedSessionsInterrupted();
    if (orphaned.length > 0) {
      console.log(`[portal] marked ${orphaned.length} session(s) interrupted (server restarted mid-run)`);
    }
    // Said in the conversation too, so what the run left open is settled
    // there for good, and not taken up again as running by the next run.
    for (const id of orphaned) this.record(id, "portal_status", { status: "interrupted", restarted: true });
    const unsent = this.settleOrphanedMessages();
    // A subagent in the background ran in the last server's process, in a chat
    // that may well have been idle: nothing above ends it, and it would show
    // as running for good.
    for (const open of openDetachedSubagents()) {
      this.record(open.sessionId, "portal_subagent", {
        type: "portal_subagent", op: "end", id: open.id, detached: true, status: "stopped", error: "The portal restarted while it ran",
      });
    }
    // A command's end is written when pi answers it. One the last server was
    // holding never will be: it failed, with what it threw if it did. The page
    // cannot tell one still waiting on a dialog from one that never will.
    for (const c of unansweredCommands()) {
      this.record(c.sessionId, "portal_command_end", { of: c.seq, error: c.error ?? "The portal restarted before it answered" });
    }
    // Answers the last server took while it was stopping: they go to the agent now, as one given after a restart does.
    for (const held of takeHeldAnswers()) this.passOnAnswers(held.sessionId, held.questions, held.answers);
    return [...new Set([...orphaned, ...unsent])].filter((id) => {
      const row = getSession(id);
      return Boolean(row?.channel_slug && row.channel_key);
    });
  }

  /**
   * Messages sent into a run the previous server did not live to see through.
   *
   * The list of what was waiting died with it, and left alone they sat at the
   * foot of the chat under everything said since. pi's file says which of them
   * it took in: one found there beyond the messages already accounted for was
   * read, and the rest never reached it. Put where the run ended, which is as
   * near as can be told to where the agent read them.
   */
  private settleOrphanedMessages(): string[] {
    const lost: string[] = [];
    const bySession = new Map<string, ReturnType<typeof unsettledMessages>>();
    for (const m of unsettledMessages()) bySession.set(m.sessionId, [...(bySession.get(m.sessionId) ?? []), m]);
    for (const [sessionId, list] of bySession) {
      const said = this.saidInFile(sessionId);
      // pi's file could not be read, so which of them it took in cannot be
      // told. Marked as that rather than as never sent: one it did read and
      // answer, offered again as "not sent", would be sent twice.
      if (!said) {
        this.record(sessionId, "portal_unsent", {
          seqs: list.map((m) => m.seq),
          prompts: Object.fromEntries(list.map((m) => [m.seq, m.prompt])),
          restarted: true,
          unsure: true,
        });
        lost.push(sessionId);
        continue;
      }
      // Each by the words pi was given, where it said what it made of them: a
      // template is in the file as what it expanded to.
      const words = (m: { message: string; prompt?: Record<string, unknown>; payload?: Record<string, unknown> }) =>
        unspoken(String((m.prompt ?? m.payload)?.queuedAs ?? m.message));
      const left = new Map<string, number>();
      for (const text of said) left.set(text, (left.get(text) ?? 0) + 1);
      const orphans = new Set(list.map((m) => m.seq));
      for (const m of sentMessages(sessionId)) {
        if (!orphans.has(m.seq)) left.set(words(m), (left.get(words(m)) ?? 0) - 1);
      }
      const unsent: typeof list = [];
      for (const m of list) {
        if ((left.get(words(m)) ?? 0) > 0) {
          left.set(words(m), left.get(words(m))! - 1);
          this.record(sessionId, "portal_taken", { seq: m.seq, prompt: m.prompt });
        } else unsent.push(m);
      }
      if (unsent.length) {
        this.record(sessionId, "portal_unsent", {
          seqs: unsent.map((m) => m.seq),
          prompts: Object.fromEntries(unsent.map((m) => [m.seq, m.prompt])),
          restarted: true,
        });
        lost.push(sessionId);
      }
    }
    return lost;
  }

  /**
   * What the person said, as pi's file for a session has it; undefined when
   * that cannot be read. No file at all is nothing said: pi writes it with the
   * first message it takes in. A container's pi names it by where the file is
   * inside the container, which is the session's own folder here.
   */
  private saidInFile(sessionId: string): string[] | undefined {
    const session = getSession(sessionId);
    let file = session?.pi_session_file;
    if (!file) return [];
    if (session?.executor !== "host" && file.startsWith(CONTAINER_SESSION_DIR)) {
      file = path.join(SESSION_ROOT, sessionId, file.slice(CONTAINER_SESSION_DIR.length));
    }
    try {
      return userTexts(readFileSync(file, "utf8"));
    } catch (e) {
      console.error(`[portal] could not read the history of ${sessionId}: ${(e as Error).message}`);
      return undefined;
    }
  }

  isRunning(sessionId: string): boolean {
    return this.live.get(sessionId)?.client.running ?? false;
  }

  /** A pi process is up or starting for it: only then is there anything for discard() to stop. */
  isLoaded(sessionId: string): boolean {
    return this.live.has(sessionId) || this.starting.has(sessionId);
  }

  /**
   * True when a compaction has this session's turn in hand — either the
   * compaction itself is still going (it caught the run mid-turn), or the
   * compaction has finished and the resume that carries the turn on has not
   * landed yet. The session reads idle through that second half as well, and
   * that idle is not a real end either: the task-completion watcher (trackEnd)
   * must not settle a run on it, or it would drop the run from its registry
   * while the session still works and let the queue loop launch a second
   * session for the same Task. This is the single source of truth for that
   * question, mirroring how ntfy suppresses the same idle from a "chat
   * finished" alert. The same question covers a run that ended with the model
   * cut off at its output limit (cutOffResumePending): that idle is not a real
   * end either, and settling on it is what made the Task start a brand-new
   * session from nothing while the work was still in hand. A run that ended with
   * only its thinking — no answer, no work asked for — sits in the same gap.
   */
  isCompacting(sessionId: string): boolean {
    return (
      this.compactionInterruptedRun.has(sessionId) ||
      this.compactionResumePending.has(sessionId) ||
      this.cutOffResumePending.has(sessionId)
    );
  }

  /** What the chat's last load could not load (see PiClient.loadErrors): nothing while its pi is not running, or where the executor cannot say. */
  loadErrors(sessionId: string): LoadError[] {
    return this.live.get(sessionId)?.client.loadErrors?.() ?? [];
  }

  /** Stream updates in memory; persist completed messages and lifecycle metadata. */
  private record(sessionId: string, type: string, payload: unknown): EventRow | undefined {
    // A status line or a widget describes the chat; nobody is using it. An
    // extension that refreshes one every second kept the idle clock at zero, and
    // the reaper never let go of the chat. What an extension says to its
    // browser half is the same: said on its own clock, with nobody there.
    if (type !== "portal_extension_ui" && (type !== "extension_ui_request" || isDialog((payload as { method?: unknown })?.method))) this.touch(sessionId);
    if (EPHEMERAL_EVENTS.has(type)) {
      // Still deliver it to anyone attached right now, with a negative seq so
      // it can never be confused with a stored event during replay.
      // Timed like a stored one, so a page can say how long it has lasted.
      // Numbered by the live stream's own count: two in one millisecond had
      // the same seq, and a page telling them apart by it took the second for
      // the first. A subagent's stream is kept there too, for a page that
      // opens mid-message.
      this.emit(
        `session:${sessionId}`,
        type === "portal_subagent_live" ? this.stream.subagentLive(sessionId, payload) : this.stream.ephemeral(sessionId, type, payload),
      );
      return undefined;
    }
    const row = this.stream.record(sessionId, type, payload);
    this.emit(`session:${sessionId}`, row);
    return row;
  }

  /**
   * Messages sent mid-run that pi has not taken in yet, oldest first.
   *
   * Shown waiting at the foot of the conversation until pi takes one in —
   * after the step it is on for a steer, at the end of the run for a
   * follow-up — and then where that happened, which is where the agent read
   * it. A Stop drops what is still waiting: pi would keep it queued and slip
   * it into the next run, unasked.
   */
  private waiting = new Map<string, Waiting[]>();

  /**
   * The tail of the messages on their way to pi, per session: each resolves
   * once pi has accepted it or refused it. See submit().
   */
  private sending = new Map<string, Promise<void>>();

  /** A run's failure, reported ahead of its agent_settled: see the client's forward(). */
  private failed = new Set<string>();

  /**
   * Messages handed to pi while it was idle, per session, whose own start has
   * not come yet. Each starts the run it is handed to, so the first message
   * from the person in that run is it — whatever pi made of its words — and
   * not a waiting one that happens to say the same. One that was waiting its
   * turn behind another is placed by it.
   */
  private fresh = new Map<string, { waiting?: Waiting }[]>();

  /** What pi says is in its queue, per session, from its queue_update events. */
  private piQueue = new Map<string, PiQueue>();

  /**
   * Slash commands pi queued into a run — a template, a skill — per session,
   * with the words pi queued. Not chat messages, so nothing waits for them on
   * the page; kept so a Stop that drops one can say so. See dropWaiting.
   */
  private queuedCommands = new Map<string, { command: string; queued: Queued }[]>();

  /** Places a message sent into a run where pi took it in. */
  private placeTaken(sessionId: string, message: Waiting): void {
    if (this.unwait(sessionId, message)) this.record(sessionId, "portal_taken", { seq: message.seq, prompt: message.prompt });
  }

  /** pi started a message from the person: the waiting one it is, now in place. */
  private takeIn(sessionId: string, content: unknown): void {
    const starting = this.fresh.get(sessionId);
    if (starting?.length) {
      const [own] = starting.splice(0, 1);
      if (!starting.length) this.fresh.delete(sessionId);
      if (own.waiting) this.placeTaken(sessionId, own.waiting);
      return;
    }
    const text = textOf(content);
    const images = Array.isArray(content) ? content.filter((c) => c?.type === "image").length : 0;
    const list = this.waiting.get(sessionId) ?? [];
    // As pi finds it in its own queue: the steers first, then the follow-ups,
    // each by the words pi queued, oldest first — a typed steer overtakes a
    // spoken follow-up sent before it. One whose client could not say what pi
    // queued, by the words it was sent with: exactly, or with the note a
    // spoken turn carries, and with as many pictures — a picture on its own
    // has no words, and every message ends with none.
    const inLane = (lane: Queued["lane"]) => list.find((m) => m.queuedAs?.lane === lane && m.queuedAs.text === text);
    const taken =
      inLane("steering") ??
      inLane("followUp") ??
      list.find((m) => !m.queuedAs && (text === m.message || text === AUDIO_MESSAGE_PREFIX + m.message) && images === m.images);
    if (taken) {
      this.placeTaken(sessionId, taken);
      return;
    }
    const commands = this.queuedCommands.get(sessionId) ?? [];
    const command = commands.findIndex((c) => c.queued.text === text);
    if (command >= 0) commands.splice(command, 1);
    if (!commands.length) this.queuedCommands.delete(sessionId);
  }

  /** Whether pi still holds a message, taking it off `queue` if so. */
  private stillQueued(queue: PiQueue, message: { message: string; queuedAs?: Queued }): boolean {
    for (const lane of message.queuedAs ? [message.queuedAs.lane] : (["steering", "followUp"] as const)) {
      const at = queue[lane].findIndex((text) =>
        message.queuedAs ? text === message.queuedAs.text : text === message.message || text === AUDIO_MESSAGE_PREFIX + message.message,
      );
      if (at < 0) continue;
      queue[lane].splice(at, 1);
      return true;
    }
    return false;
  }

  /**
   * The run is over. Anything that was in pi's queue, is not any more, and
   * was not matched when pi started it was taken in all the same, and is put
   * here. One pi still holds stays waiting: a Stop that could not take it out
   * leaves it for the next run. One still on its way to pi is not placed
   * either: it goes into the run it starts, and is placed when that run takes
   * it in.
   */
  private settleWaiting(sessionId: string): void {
    const now = this.piQueue.get(sessionId);
    const queue: PiQueue = { steering: [...(now?.steering ?? [])], followUp: [...(now?.followUp ?? [])] };
    const list = this.waiting.get(sessionId) ?? [];
    const taken = list.filter((m) => m.inPi && !this.stillQueued(queue, m));
    for (const m of taken) this.placeTaken(sessionId, m);
    const commands = (this.queuedCommands.get(sessionId) ?? []).filter((c) =>
      this.stillQueued(queue, { message: c.command, queuedAs: c.queued }),
    );
    if (commands.length) this.queuedCommands.set(sessionId, commands);
    else this.queuedCommands.delete(sessionId);
  }

  /**
   * Stopped before pi took them in: out of pi's queue, and marked as never
   * sent. Without a client, pi is gone and its queue with it. One not handed
   * to pi yet finds itself gone from the list and is never sent: see submit().
   *
   * A pi whose queue cannot be cleared — one in a container, which has no
   * command for it — keeps what it holds, and goes on to read it. Those stay
   * waiting, to be placed where it does, rather than shown as not sent.
   *
   * A slash command pi had queued goes with the rest; it has no line on the
   * page to mark, so a notice says it never ran.
   *
   * `only`, when given, limits it to those: see abort().
   */
  private dropWaiting(sessionId: string, client?: PiClient, only?: Set<Waiting>): void {
    const list = this.waiting.get(sessionId) ?? [];
    const commands = this.queuedCommands.get(sessionId) ?? [];
    if (!list.length && !commands.length) return;
    let cleared = !client;
    if (client?.clearQueue) {
      try {
        client.clearQueue();
        cleared = true;
      } catch (e) {
        console.error(`[portal] could not clear the queue of ${sessionId}: ${(e as Error).message}`);
      }
    }
    if (cleared) {
      this.queuedCommands.delete(sessionId);
      for (const c of commands) {
        this.record(sessionId, "portal_notice", {
          text: `${c.command.split("\n")[0]} was dropped before the agent read it, so it never ran.`,
          error: true,
        });
      }
    }
    const dropped = list.filter((m) => (!only || only.has(m)) && (cleared || !m.inPi));
    if (!dropped.length) return;
    const rest = list.filter((m) => !dropped.includes(m));
    if (rest.length) this.waiting.set(sessionId, rest);
    else this.waiting.delete(sessionId);
    this.record(sessionId, "portal_unsent", {
      seqs: dropped.map((m) => m.seq),
      prompts: Object.fromEntries(dropped.map((m) => [m.seq, m.prompt])),
    });
  }

  /**
   * Takes back messages sent mid-run that pi has not read yet: `seq` is
   * dropped for good, or — with `direct` — sent first, after the run is
   * stopped. Whatever else waits keeps its order and goes in behind.
   *
   * pi can only empty its queue as a whole, so that is what is done, and the
   * messages that stay are sent again, as they were: the same words, pictures
   * and lane, under new numbers, in the order they were sent. Sent now, the
   * others go in as follow-ups, since the run they steered is gone.
   */
  async takeBackWaiting(sessionId: string, seq: number, direct: boolean): Promise<void> {
    const live = this.live.get(sessionId);
    if (!live?.client.clearQueue) throw new SessionEditError("unsupported", "This agent's queue cannot be changed.");
    // Into pi's queue first, where the clearing below reaches them.
    await this.whenHanded(sessionId);
    // Nothing awaited from here to the clearing: what pi takes in meanwhile is
    // seen by takeIn, and is not on the list any more.
    const pulled = (this.waiting.get(sessionId) ?? []).filter((m) => m.inPi);
    const chosen = pulled.find((m) => m.seq === seq);
    if (!chosen) throw new SessionEditError("busy", "The agent has taken that message in already.");
    live.client.clearQueue();
    const rest = pulled.filter((m) => m !== chosen);
    const again = direct ? [chosen, ...rest] : rest;
    for (const m of pulled) {
      this.unwait(sessionId, m);
      deleteEvent(m.seq);
      this.tellRemoved(sessionId, { from: m.seq, to: m.seq + 1 });
    }
    // The pictures of the messages sent again stay on disk; a dropped one's go.
    if (!direct) dropImages(IMAGE_ROOT, sessionId, storedIn(chosen.prompt));
    if (direct && live.client.running) await this.abort(sessionId);
    for (const m of again) {
      const images = loadImages(IMAGE_ROOT, sessionId, storedIn(m.prompt));
      // Sent now, the others wait for the run the chosen one starts: as
      // steers, pi would read them in its first model request, together with
      // it. Behind it, as follow-ups, they are answered after it.
      const steer = !direct && m.prompt.steer === true;
      await this.prompt(sessionId, m.message, {
        ...(m.prompt.voice === true ? { voice: true } : {}),
        ...(images.length ? { images } : {}),
        ...(steer ? { steer: true } : {}),
      });
    }
  }

  /** Takes one message off the waiting list; false if it was no longer on it. */
  private unwait(sessionId: string, message: Waiting): boolean {
    const list = this.waiting.get(sessionId) ?? [];
    if (!list.includes(message)) return false;
    const rest = list.filter((m) => m !== message);
    if (rest.length) this.waiting.set(sessionId, rest);
    else this.waiting.delete(sessionId);
    return true;
  }

  /**
   * Until the messages being handed to pi right now are in its queue, where a
   * Stop can take them out. pi's preflight is asynchronous — extension input
   * handlers run first — and one that landed after the queue was cleared would
   * be picked up by the run as it wound down, or start the next one. Bounded:
   * a handler stuck on something is not a reason for Stop to hang.
   */
  private async whenHanded(sessionId: string, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const handing = (this.waiting.get(sessionId) ?? []).flatMap((m) => (m.handing ? [m.handing] : []));
      const left = deadline - Date.now();
      if (!handing.length || left <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(handing),
        new Promise<void>((resolve) => (timer = setTimeout(resolve, left))),
      ]);
      clearTimeout(timer);
    }
  }

  /**
   * Compact on request.
   *
   * Marked running for the same reason a prompt is: it takes a model call and
   * a minute, and without it the composer showed nothing, the transcript
   * showed nothing, and there was no Stop to press — a long compaction was
   * indistinguishable from a hung portal.
   */
  async compact(sessionId: string, instructions?: string): Promise<void> {
    // One at a time. A second request used to overwrite the tracked promise,
    // and whichever finished first then cleared it and published idle while
    // the other was still going — which is exactly the state prompt() checks
    // for before deciding it is safe to start.
    const inFlight = this.compacting.get(sessionId);
    if (inFlight) return inFlight;

    // Before starting pi, not after: on a cold session that takes seconds, and
    // those are exactly the seconds with no activity line and no Stop.
    this.mark(sessionId, "running");
    const run = (async () => {
      const client = await this.ensureClient(sessionId);
      // Stop pressed while pi was still starting. There was nothing to abort
      // at the time, so it is honoured here instead of starting a compaction
      // that the user has already asked not to happen.
      if (this.cancelPending.delete(sessionId)) return;
      await client.compact(instructions);
    })();
    // Held so a Stop, and the next prompt, can wait for it — see abort().
    this.compacting.set(sessionId, run);
    try {
      await run;
    } finally {
      this.compacting.delete(sessionId);
      this.cancelPending.delete(sessionId);
      // No agent run, so no agent_settled arrives to clear it.
      this.mark(sessionId, "idle");
      // The session has fully stopped compacting, so under the single-active
      // setting it may hand the room to the next request, if it was holding it.
      if (singleActiveSessionEnabled()) void this.processQueue();
    }
  }

  /** Let go of whatever resume a session was holding the room through — the
   * gap before a compaction's resume, or the gap before a cut-off run's carry-on
   * — so the room can pass on and the attempt settles like any ended run. */
  private clearResumePending(sessionId: string): void {
    this.compactionResumePending.delete(sessionId);
    this.cutOffResumePending.delete(sessionId);
  }

  /**
   * A failed auto-compaction, said once and then acted on.
   *
   * pi writes a chat's summary with a model call like any other, and that call
   * can fail — the answer runs out of room and stops before the summary is
   * complete, the provider is down, the model was taken away. pi says so and
   * asks again at the next turn boundary, and again after that, and nothing about
   * the chat changes between the attempts: one chat of that shape spent five
   * hours on thirty-four attempts of four minutes each, answering nothing, with
   * its context full the whole time. So the failure is said in the chat, and
   * after it has failed twice in a row the attempts are stopped — see
   * `stopAutoCompaction` — instead of the chat quietly eating its time. A
   * compaction stopped by the person is not a failure.
   *
   * The one shape of failure with a remedy in numbers — the summary not fitting the answer
   * the model has — is worked for first, by `giveCompactionRoom`, in the gap between the
   * first failure and the second. Those attempts are the portal's, so they are not counted
   * here: a ladder of three tries counted as three of the chat's would stop it for the
   * portal's own attempt.
   */
  private noteCompactionFailure(sessionId: string, msg: any): void {
    // A compaction the person stopped is not a failure of the chat's.
    if (msg.aborted === true) return;
    // pi carries the summary in result when the compaction worked.
    if (msg.result) {
      this.compactionFailures.delete(sessionId);
      // A compaction that worked still has a room to be read at it: where it left the
      // chat, against where it was asked above, and what length the chat is left carrying.
      // Both are asked here, where the document is written and the room is known — see
      // keepCompactionRoom.
      void this.keepCompactionRoom(sessionId, msg);
      return;
    }
    // One of the portal's own asks, which pi reports as a manual compaction: the
    // ladder watches its own calls, and this is no failure of the chat's. The ladder
    // is not enough on its own, and was not holding the chat at these events: its
    // `delete` runs in the ask's own `finally`, and pi writes the compaction's records
    // before its ask answers — so at a refusal of a room the portal asked the guard
    // below answered no, and a night of Tasks wrote 17 lines about a room being refused
    // into chats beside compactions that had just worked, and turned a chat's
    // compaction switch off over two of them (fact 10 of `compaction-ladder.ts`).
    // `roomAskAwaiting` holds the ask until its answer's records have been read here.
    if (msg.reason === "manual" &&
      (this.compactionLadder.has(sessionId) || this.roomAskAwaiting.has(sessionId))) {
      this.roomAskAwaiting.delete(sessionId);
      return;
    }
    // A compaction that found no cut to make, however it was asked for: the part of the
    // chat a compaction reads has nothing left to take out of it, so the room the chat
    // was asked for is refused (fact 4 — `Nothing to compact (session too small)`, and
    // pi's other words for the same answer, `Already compacted`: the newest record of
    // the read path is a cut already, which is that answer's first case, facts 9 and
    // 11). Nothing about a summary went wrong here, and no further try changes it: the state is one the
    // chat's own pair answers, not one the portal's attempts answer. Said as what it is,
    // and counted as none of the chat's — counted among its attempts, a room the chat
    // refused is what turned the chat's compaction off, over and over, for a chat that
    // was never failing and never would be.
    if (roomRefused(msg.errorMessage)) {
      this.compactionFailures.delete(sessionId);
      this.record(sessionId, "portal_notice", { text: COMPACT_ROOM_REFUSED, warning: true });
      return;
    }
    const why = compactionFailureText(msg.errorMessage);
    this.record(sessionId, "portal_notice", { text: `Auto-compaction failed: ${why}`, warning: true });
    const n = (this.compactionFailures.get(sessionId) ?? 0) + 1;
    if (n < 2) {
      this.compactionFailures.set(sessionId, n);
      // The summary did not fit the answer: that is a shape with a remedy, and the remedy is
      // numbers the portal can write. So they are tried for, before this chat is concluded
      // to be one that cannot compact — see giveCompactionRoom.
      if (summaryRanOutOfRoom(msg.errorMessage)) void this.giveCompactionRoom(sessionId);
      return;
    }
    this.compactionFailures.delete(sessionId);
    void this.stopAutoCompaction(sessionId, why);
  }

  /**
   * Work the room, for a chat whose summary will not fit one answer.
   *
   * The two ends of the summarization call, cheapest first: what the model is asked to
   * write, then the room it is given to write it in. See `compaction-ladder.ts` for the
   * measurement this works from, and for the arithmetic behind the numbers it writes.
   *
   * It ends in one of four places: the chat compacted, the room arrived and the chat
   * compacted with it, the room arrived and this chat has nothing to take out of it —
   * said as that, rather than as an attempt that failed, because it is a different thing
   * pi is reporting (fact 4) — or there was nothing to give and the chat is left to its
   * own count, where the next failure of the same shape stops the attempts as it always
   * did. What it never does is decide the chat's compaction switch: that is the person's,
   * and the count of the chat's own failures is untouched by these attempts.
   */
  private async giveCompactionRoom(sessionId: string): Promise<void> {
    if (this.compactionLadder.has(sessionId)) return;
    if (!this.live.has(sessionId)) return;
    this.compactionLadder.add(sessionId);
    // The answer of this ask is read at an event, and this is what holds it until
    // that event is read — see `noteCompactionFailure`.
    this.awaitRoomAnswered(sessionId);
    // The compact() below is pi's own, and pi stops the run before it summarises:
    // the turn that was going comes back to nobody. That is the case
    // `compactionInterruptedRun` exists for, and it has to be marked here rather
    // than where a compaction's start is read — pi's settled line for the run it
    // aborted arrives *before* this compaction's own start does, so by the time
    // that start is seen the run is over and the marker would be a beat late.
    // Marked late or not at all, the idle the aborted run publishes reads as a
    // finished chat: the Task watcher settles the attempt as failed and the queue
    // launches a brand-new session that starts the Task again from nothing — which
    // is what a chat whose compaction finally worked kept doing, six attempts in a
    // row on one Task, each one starting the same brief over.
    if (this.inRun.has(sessionId)) {
      this.compactionInterruptedRun.add(sessionId);
      // The idle before the resume lands is not a finished chat: the same
      // suppression a compaction caught mid-turn asks for.
      markCompactionResume(sessionId);
    }
    // Three answers, not two: pi's compaction can also say there is nothing to take
    // out (`Nothing to compact (session too small)`, or `Already compacted`), which is
    // the room written where no cut can be reached — see facts 4, 9 and 11 of
    // `compaction-ladder.ts`. It is not a summary too long for one answer, and a chat
    // that cannot be cut is not a chat whose summary was too long, so it is not called
    // a failure here.
    let refusedRoom = false;
    const worked = async (instructions?: string): Promise<"compacted" | "nothing" | "failed"> => {
      try {
        await this.compact(sessionId, instructions);
        return "compacted";
      } catch (error) {
        // The reason is pi's own sentence, which the chat hears from its compaction_end.
        const refused = roomRefused(
          error instanceof Error ? `${error.message} ${error.stack ?? ""}` : error,
        );
        if (refused) refusedRoom = true;
        return refused ? "nothing" : "failed";
      }
    };
    try {
      const client = this.live.get(sessionId)?.client;
      const state = await client?.getState?.().catch?.(() => undefined);
      const window = Number(state?.model?.contextWindow);
      const answer = Number(state?.model?.maxTokens);

      // One: the same call, with the summary bounded in words and the model's own reasoning
      // out of the answer's way. Reasoning is written from the same answer the summary is
      // written in, and a model that thinks 4,000 tokens about a summary has 4,000 tokens
      // less of it for the summary.
      const thinking = String(state?.thinkingLevel ?? "");
      this.record(sessionId, "portal_notice", {
        text: `Auto-compaction asked for a summary longer than the model can write in one answer. Trying it once more with the summary asked for short — under 1,200 words, in bullets, with nothing quoted from the source it read${thinking && thinking !== "off" ? `, and thinking off for the attempt` : ""}.`,
        warning: true,
      });
      if (thinking && thinking !== "off") await client?.setThinkingLevel?.("off").catch(() => {});
      const short = await worked(COMPACT_SHORT_SUMMARY);
      if (thinking && thinking !== "off") await client?.setThinkingLevel?.(thinking).catch(() => {});
      if (short === "compacted") {
        this.compactionFailures.delete(sessionId);
        this.record(sessionId, "portal_notice", { text: "That worked: the chat is compacted, and its compaction is left to run as it was." });
        return;
      }

      // Two: the numbers this model's size asks for — its window, its answer, and the
      // plan drawn from them, beside the part of this chat no compaction reads. The part
      // is not a luxury here: `Nothing to compact (session too small)`, the answer this
      // path is reached on, is a cut out of reach, and a keep chosen without that part in
      // the sum (fact 7) is a keep past the point a cut can reach whatever the chat adds —
      // the chats that failed were keeping 90,000 of a 131,072 window verbatim, which is a
      // head of 25,000 for a model with a 16,384-token answer, and the answer for that is a
      // smaller keep-recent, not a bigger one. Where the part leaves no plan at all, the
      // model's own pair is still what every other chat on this model reads, and this chat
      // is told at its own landing or its wall that no pair answers it.
      const modelKey = await this.modelKeyOfClient(client);
      // The pair this chat is asked for: the largest reading on the books that leaves one,
      // this chat's own reading where the model's largest is larger than any pair fits
      // (fact 8: one chat's instructions being larger than any pair fits says nothing of
      // the chats that read less), and the model's own pair only where no reading of
      // either exists. That last case is what a chat whose part is at the point these
      // numbers ask above is not: it is told at its own landing, and the other chats on
      // this model still read this pair here.
      const plan = this.pairAskedForChat(sessionId, modelKey, window, answer);
      if (!plan) {
        this.record(sessionId, "portal_notice", {
          text: `That did not work, and ${modelKey || "this chat's model"} has no compaction numbers that would: a summary of what its window leaves to write about is longer than one of its answers, so a compaction here costs a model call and takes no tokens out. What is left to make is the answer itself, or the window: Max output tokens and the context window on its row in Settings → Providers.`,
          warning: true,
        });
        return;
      }
      const room = planRoom(plan);
      const own = effectiveCompactionTokens(readCompactionSettings(), modelKey);
      const changed = own.keepRecentTokens !== room.keepRecentTokens || own.reserveTokens !== room.reserveTokens;
      if (changed) {
        await writeCompactionModelRoom(modelKey, room);
        noteCompactionPlan(modelKey, room);
        await client?.refreshSettings?.().catch(() => {});
      }
      // The same numbers answer every chat the portal stopped on this model, and they are
      // switched back where they are open — the same act the person's Context card does.
      const answered = clearCompactionStops(modelKey ? { modelKey } : {});
      void this.resumeStoppedCompaction(answered, modelKey);
      this.record(sessionId, "portal_notice", {
        text: `Giving ${modelKey || "this chat's model"} the compaction its own size asks for: keep-recent ${tokensOf(room.keepRecentTokens)}, keep-free ${tokensOf(room.reserveTokens)} — it compacts above ${tokensOf(plan.triggersAtTokens)} (${plan.triggersAtPercent}% of its ${tokensOf(window)} window), a chat that gets there has added ${tokensOf(plan.progressTokens)} of conversation since its last compaction, beside the ${tokensOf(plan.carriedSummaryTokens)} of summary that compaction left and the ${tokensOf(room.keepRecentTokens)} it keeps word for word, so the head written into one summary is ${tokensOf(plan.headTokens)}, and a summary that works leaves the chat at ${tokensOf(plan.landsAtTokens)} — which it then works ${tokensOf(plan.progressTokens)} of conversation before the next one is asked for.${answered.length ? ` That is the room ${answered.length === 1 ? `chat ${answered[0]}` : `${answered.length} chats`} the portal stopped earlier was waiting for.` : ""} Trying it again.`,
        warning: true,
      });
      const again = await worked();
      if (again === "compacted") {
        this.compactionFailures.delete(sessionId);
        this.record(sessionId, "portal_notice", { text: "That worked: the chat is compacted, and its compaction is left to run as it was." });
        return;
      }
      if (again === "nothing") {
        this.record(sessionId, "portal_notice", {
          text: `Pi has nothing to take out of this chat: what it has added since its last compaction is less than the ${tokensOf(room.keepRecentTokens)} these numbers keep, so no cut is reachable here, and the same call asked again says so again. Nothing about a summary went wrong, and this chat's own count is untouched. The room is written under ${modelKey || "this chat's model"}'s name and takes effect at the next compaction a chat on it reaches — that is what the other chats on it get. What answers this one is a new chat, or Max output tokens on its row in Settings → Providers: the summary a chat carries into the next one is as long as one of the model's answers, and the answer is the only room that lets it grow.`,
          warning: true,
        });
        return;
      }
      this.record(sessionId, "portal_notice", {
        text: "That did not work either. The chat keeps making its own attempts; the next one that fails for the same reason stops them, and says so here.",
        warning: true,
      });
    } finally {
      this.compactionLadder.delete(sessionId);
      // The ask is let go here only where its answer is not a refusal of the room:
      // pi writes the record of a refusal and answers after writing it, so at a
      // refusal the claim stays, and `noteCompactionFailure` lets it go at the
      // record. An ask that never reached a compaction — stopped on the way out,
      // or a client with no such call — has no record coming, and nothing is
      // allowed to hold this chat's next ask.
      if (!refusedRoom) this.noteRoomAnswered(sessionId);
      // A marker no compaction_end handed over: the attempt was stopped on the way
      // out, or never reported, so nothing is coming for this turn and the room it
      // was held for stops being held here.
      this.compactionInterruptedRun.delete(sessionId);
      // Where a compaction did take the turn and hand it on, the run had already
      // settled by the time its end came — pi stops the run before it summarises —
      // so the settle found no marker to schedule a resume at. With the attempts
      // over, that is what is left to do; the line is the one a mid-turn
      // compaction's end sends, and its own guards say whether anything is still
      // in hand. Unsaid, the chat sits idle with its turn in nobody's hands and
      // the Task it was working is settled as failed beside work that was not lost.
      // Not where an ask was refused with no cut to make: that ask changed nothing
      // about the chat, so a line about picking the turn up beside it is read as an
      // order to work, which is a chat answering the same sentence every turn.
      if (!refusedRoom && this.compactionResumePending.has(sessionId)) this.scheduleResumeAfterCompaction(sessionId);
    }
  }

  /**
   * Read the room at a compaction that worked: what it took out of the chat, and what
   * length it left the chat carrying.
   *
   * Two questions are answerable at the one moment a compaction reports, and the second
   * is asked only where the first says the room was won.
   *
   * Whether this compaction won any room at all is pi's own two numbers, and they say a
   * state no pair of numbers this chat runs on takes out of (`compaction-ladder.ts`,
   * fact 6): the chat left at the point it is asked above again, so the next turn asks
   * again and the next compaction has only what the chat just added to take out of. What
   * sits above the reach of those numbers is the part of the chat's context no compaction
   * reads — its instructions and the tools it is offered — and a chat whose last keep and
   * last document are already at its trigger point is not got below it by compacting more.
   * That is `bWDX-fMbF8eo` (8 November), at the numbers this module writes for this
   * model's window: seven compactions in half an hour, each taking 6,400-7,000 tokens out
   * of a context it had only just been asked above and leaving it at 95,665 → 108,816 of
   * a 131,072-token window against the 98,072 it was asked above at. Its document climbed
   * to the model's answer there, and the merge after it stopped in the middle — which is
   * what a chat that has been left that way looks like, and what the pair of notices came
   * from. Nothing about a summary went wrong, so the chat's own count of failures is not
   * what stops it: the attempts are stopped at the compaction that won none, and said once
   * per chat with the two numbers (see `roomNeverWon` and `COMPACT_NO_ROOM_NOTICE`).
   *
   * That reading was made at the seventh compaction of such a chat, and it is the part it
   * came from that says the state was there from the first one (`compaction-ladder.ts`,
   * fact 7): the same landing, less what these numbers keep word for word and the document
   * they left beside them, is the part of the chat no compaction reads — its instructions
   * and the tools it is offered. In the chat that asked for this fix that part is 62,260
   * of a 131,072-token window, and pi's own count of the system message such a chat carries
   * every turn says the same of its 65,113. A keep chosen without that term in the sum is
   * a keep past the point a cut can reach whatever the chat adds, so the pair this module
   * names for the model alone is the wrong pair for that chat, and the chat's second
   * compaction has only what its first one just added to take out of.
   *
   * So the part is read here — at the one moment it is known, and kept on the books
   * (db.ts's `chatFixedPart`, and `modelFixedPart` for the pair pi scopes to a model, which
   * is why the largest reading any of a model's chats reported is what is held there: those
   * numbers are what every chat on it reads) — and the plan is asked again with it
   * (`planForModel`'s `fixedTokens`). Two readings are asked, and they are two questions:
   * this chat's own is what this chat is asked with, and the model's largest is what a pair
   * written under its name has to answer for. Where the largest leaves a pair, it answers
   * both (fact 7's term: a pair with a cut above the largest part has one above all of
   * them); where it answers nothing, one chat's instructions being larger than any pair fits,
   * this chat is asked at its own, and the chat at a part no pair answers is the one stopped
   * and told, at its own numbers rather than the model's (fact 8, measured on the 9 November
   * Task runs: fourteen of sixteen chats on one model were called unanswerable, and died at
   * 97% of their windows, because of the largest of a fifteenth). Asked at either landing,
   * not only at the one that won none: on this machine's model the reading above reached its
   * stop at a chat's fourth compaction, and the room the run needed had already been spent
   * three times over. Where a pair is left that is other than the one the chat runs on, it
   * is written and the attempts are left running: the next compaction has a head of real
   * conversation to take out of, and the state that asked for a notice stops being what
   * these chats do. The switch is taken, and the line said, only where this chat's own
   * reading leaves no pair at all — a chat whose instructions and tools are at the point it
   * is asked above has no cut in any numbers, and is a chat whose answer is a new chat — or
   * where the pair the chat runs on is already the pair asked with it, which is its own
   * numbers answered.
   *
   * Where the room was won, the question left is the length of the document. A pair of
   * numbers bounds where a chat is compacted; nothing about a pair bounds the document
   * a compaction writes. pi's update prompt hands the previous summary back to
   * the model and asks that everything in it be kept (`compaction-ladder.ts`, fact 2), so
   * a long chat's document climbs from one compaction to the next — `bWDX-fMbF8eo` (8
   * November) went 3,639 → 9,017 → 16,140 → 24,586 → 34,591 → 49,580 → 55,387 characters
   * of summary over seven rounds half an hour apart, on the numbers this module writes for
   * this model's window, and its last round wrote 16,367 tokens: a whole answer, so the
   * round after it stopped in the middle and the chat heard the pair of notices.
   *
   * The plan leaves room for that climb, and its room is the wrong question for the
   * chat: the number it is built around (`SUMMARY_ROOM_TO_GROW`) is what the plan keeps
   * beside the document it draws so that document is not at the answer's own length,
   * and a chain of these reaches the cap whatever that room is — `jUpqIIxeWIWe` (8
   * November), on the numbers this module writes for this model's window, was at 36,017
   * and 41,681 of its 131,072 after two compactions, carrying a document of 11,993 of
   * the model's 16,384-token answer, and its third merge asked for that document plus
   * what the model writes about the head beside it and stopped in the middle. What
   * bounds the chain is the merge itself: `nextDocumentFitsFor` answers whether the
   * document the chat is carrying, with what this model writes about the head its own
   * numbers leave beside it (fact 5), still fits one answer. Where it does not, the
   * next merge is the failure, and the bounded ask is worked here rather than after it;
   * where it does, the document is left as it is and the chat keeps its plan's landing.
   * On this machine's model that room is 4,000 tokens of its answer, so the ask is worked
   * at most of a long chat's compactions and pays a second summarization for each — the
   * measurements say the model writes at more than that whatever it is asked (fact 1), so
   * the ask is what keeps the document there; the alternative is the pair of notices at
   * every third compaction, which is what the person reported.
   *
   * Said nothing where the room was won and the document is inside the merge's room. A
   * compaction that works is silent about it; what earns a line is the state where no
   * further compaction changes what the chat does — that one is said, and stopped.
   */
  private async keepCompactionRoom(sessionId: string, msg: any): Promise<void> {
    // One act at a time on a chat, and not beside the ladder: these are the same call on
    // the same document, and the ladder's answer about it is the fuller one.
    if (this.compactionLadder.has(sessionId)) return;
    const client = this.live.get(sessionId)?.client;
    if (!client) return;
    const state = await client?.getState?.().catch?.(() => undefined);
    const window = Number(state?.model?.contextWindow);
    const answer = Number(state?.model?.maxTokens);
    const size = { contextWindow: window, maxTokens: answer };
    const modelPlan =
      Number.isFinite(window) && Number.isFinite(answer) ? planForModel(size) : null;
    // A model this module has no plan for has no head to be measured beside its document:
    // its answer is the ladder's, and the ladder is said where the chat fails on it. This
    // gate stays the model's own reading, and not a chat's: a chat whose part leaves no
    // plan is stopped below, where that is said, not returned past here in silence.
    if (!modelPlan) return;
    // Where this chat is asked above again, on the numbers it actually runs on: a chat
    // that has never been sized is on pi's or a person's pair, and the plan's own point
    // is not what the next turn is measured against.
    const modelKey = modelKeyOfState(state);
    const settings = readCompactionSettings();
    const own = effectiveCompactionTokens(settings, modelKey);
    const askedAbove = Math.floor(window) - Number(own.reserveTokens);
    // The room this compaction won, and the part of the chat its own landing says no
    // compaction reads. Not asked of a compaction the portal itself started (that is a
    // manual one, and this chat is in the ladder's hands over its document), and the
    // landing of a pi that does not report one is unknown, not unwon.
    let plan = modelPlan;
    if (msg.reason !== "manual") {
      const landed = landedRoomOf(msg);
      // The part of this chat that is not its conversation: its landing, less what these
      // numbers keep word for word and the document they left beside them. Kept for the
      // later readings of this chat and of its model's, which is where a chat reopened
      // after a restart, or a later compaction whose tools changed, is asked again.
      const readPart = fixedPartOf(landed, own.keepRecentTokens, carriedSummaryOf(msg));
      if (readPart > 0) {
        noteChatFixedPart(sessionId, readPart);
        if (modelKey) noteModelFixedPart(modelKey, readPart);
      }
      // This chat's own reading, and the largest reading any of this model's chats
      // reported, of the part no compaction reads. They are two questions, and fact 8 of
      // `compaction-ladder.ts` says one number does not answer both: the chat's own is
      // what this chat is asked with, since a pair drawn for a part this chat does not
      // read is a pair that wins this chat no room, or takes room out of it slower than it
      // should; the model's largest is what a pair written under this model's name has to
      // answer for, since pi reads these numbers later for every chat on it, the ones with
      // longer instructions included. Where the largest leaves a pair it is the pair for
      // both — a pair that leaves a cut above the largest part leaves one above all of
      // them. Where it answers nothing, one chat's instructions being larger than any pair
      // fits, this chat is asked at its own, and the chat at a part no pair answers is the
      // one stopped and told below, at its own numbers rather than the model's. Fourteen
      // chats in a row of 9 November Task runs were called unanswerable, and died at 97%
      // of their windows, on the largest reading of a fifteenth.
      const ownPart = Math.max(readPart, chatFixedPart(sessionId));
      const modelPart = modelFixedPart(modelKey);
      const chatPlan = planForModel(size, ownPart);
      const askedPair = planForModel(size, modelPart) ?? chatPlan;
      // A pair that answers this chat. The model's own pair — asked with no part at all —
      // is not in that answer: this chat's compaction has just said its part is above its
      // conversation, and a pair drawn as though nothing were is a pair that wins nothing.
      plan = askedPair ?? modelPlan;
      // The pair the portal may write, and whether it is a pair other than the one this
      // chat runs on. Both branches below ask the same act, and neither is a pair the
      // portal writes over a person's own numbers.
      const writable = Boolean(modelKey) && modelRoomMayBeSized(settings, modelKey, compactionPlanFor(modelKey));
      const pairRoom = askedPair ? planRoom(askedPair) : null;
      const differs =
        pairRoom !== null && (own.keepRecentTokens !== pairRoom.keepRecentTokens || own.reserveTokens !== pairRoom.reserveTokens);
      // Whether the pair this chat runs on leaves this chat a cut at all, with its own
      // part in the sum: `nothing-left-to-cut` and `fixed-part-at-the-point` are the two
      // shapes fact 4 and fact 7 say no pair of these numbers reaches, its keep counted
      // twice and the part above them coming to more than the point they are asked above,
      // so the next compaction has only what the chat just added to take out of. That is
      // what the rounds above cost: a chat on such a pair compacted two to four times and
      // took 4,812-15,116 tokens out each time, and was left at 98,106-100,164 of the
      // 98,072 it is asked above. A pair that leaves a head is left alone, and its
      // landing — not the pair — is the question below.
      const pairNow = roomShapeFor(size, own, ownPart);
      const pairOut = pairNow ? roomFaultFor(pairNow) : null;
      const unreachable = pairOut === "nothing-left-to-cut" || pairOut === "fixed-part-at-the-point";
      // A compaction that won its room, on numbers that leave this chat no cut: the pair
      // is asked where the state first proves itself, at any landing that says so, rather
      // than only at one that won none. The reading above reached the stop at a chat's
      // third or fourth compaction on this model's pair — the fourth was what turned the
      // attempts off, and the room the run needed had already been spent three times. Said
      // nothing, for the reason `applyCompactionPlan` gives: a chat whose compaction has a
      // head to take is a chat working as it should.
      if (landed && compactionRoomWonFor(landed, askedAbove)) {
        if (unreachable && writable && differs) {
          await writeCompactionModelRoom(modelKey, pairRoom!);
          noteCompactionPlan(modelKey, pairRoom!);
          await client?.refreshSettings?.().catch(() => {});
          const cleared = clearCompactionStops({ sessionId });
          if (cleared.length) void this.resumeStoppedCompaction(cleared, modelKey);
          return;
        }
      }
      if (landed && !compactionRoomWonFor(landed, askedAbove)) {
        if (writable && differs) {
          // A pair that leaves a cut, written under the model's name — the same act the
          // chat's Context card and `giveCompactionRoom` do, and silent for the reason
          // `applyCompactionPlan` gives: a chat whose compaction has a head to take is a
          // chat working as it should, and the only thing worth a line is the state where
          // no further compaction changes what the chat does. Said nothing here.
          await writeCompactionModelRoom(modelKey, pairRoom!);
          noteCompactionPlan(modelKey, pairRoom!);
          await client?.refreshSettings?.().catch(() => {});
          // Where this chat's switch was already off from an earlier stop of ours, this
          // pair is its answer, and the attempts come back with it — one act's stop does
          // not stand beside the numbers that replaced the pair it stood on.
          const cleared = clearCompactionStops({ sessionId });
          if (cleared.length) void this.resumeStoppedCompaction(cleared, modelKey);
          return;
        }
        // No pair these numbers can be made to answer this with. Said once per chat, with
        // the chat's own two numbers, the part above them named, and its auto-compaction
        // left off: what this chat earns from here is the room it has, and the wall it
        // reaches in it (see `handleContextAtWall`).
        if (!this.roomNeverWon.has(sessionId)) {
          this.roomNeverWon.add(sessionId);
          // Why the next turn asks again, in the words for the shape this chat's own pair
          // makes above the part it is given — the same words a portal start and a chat's
          // start read a pair with (`describeRoomFault`), so the three say one thing about
          // one pair. A pair that works here is a pair the chat's document outran: only the
          // two numbers are worth naming, and no shape is claimed for it.
          const shapeNow = roomShapeFor(size, own, ownPart);
          const faultNow = shapeNow ? roomFaultFor(shapeNow) : null;
          const why =
            (shapeNow && faultNow ? `${this.roomFaultWords(shapeNow, faultNow)}. ` : "") +
            `Its compaction took ${tokensOf(landed.takenTokens)} out of the chat's ${tokensOf(landed.tokensBefore)} tokens and left it at ${tokensOf(landed.estimatedTokensAfter)}, at or above the ${tokensOf(askedAbove)} these numbers ask above again, so its next turn asks again and pays for a merge of a document that only ever grows`;
          // What is offered about the numbers. A pair the portal may write was written above
          // and this branch is past it, so the pair left here is either no pair at all, or
          // one the portal may not write over — a person's own, which is theirs to type.
          // The two are not answered the same way, and a line that offers a pair that is
          // not the portal's to write is read as "what the heck is this".
          const aboutNumbers =
            pairRoom !== null && !writable
              ? `A pair does answer this — keep-recent ${tokensOf(pairRoom.keepRecentTokens)}, keep-free ${tokensOf(pairRoom.reserveTokens)}, the pair these numbers ask for a chat of this part — and it is yours to type, in this chat's Context card or on the model's row under Settings → Providers: the portal does not write over numbers of your own.`
              : `Nothing a pair of keep-recent and keep-free numbers does answers this, and nothing this model's row says does: the part they cannot reach is this chat's own instructions and the tools it is offered, read again at every turn and never taken out of a chat. What makes room is a chat that reads less — a new one, in a project whose instructions are shorter — or a shorter AGENTS.md in the folder this chat works in.`;
          await this.stopAutoCompaction(
            sessionId,
            `${why}. ${aboutNumbers}`,
            COMPACT_STOP_NO_ROOM,
          );
        }
        return;
      }
    }
    // The document, and what one more merge would write about the head this chat's numbers
    // leave beside it, still share one of this model's answers: the next merge finishes,
    // the room the numbers were drawn for is still there, and the chat is left alone.
    if (nextDocumentFitsFor(carriedSummaryOf(msg), plan.headTokens, answer)) return;
    // The compact below is pi's own, and pi stops a run before it summarises — the turn
    // that was going comes back to nobody. That is what `compactionInterruptedRun` exists
    // for, and it is marked here rather than at the compaction's own start, for the reason
    // giveCompactionRoom names: pi's settled line for the run it aborted arrives first.
    if (this.inRun.has(sessionId)) {
      this.compactionInterruptedRun.add(sessionId);
      markCompactionResume(sessionId);
    }
    // Whether an ask came back with no cut to make: the ask is then refused, and the
    // chat is left exactly as it was — see the refusal's own note.
    let refusedRoom = false;
    // The portal's own attempt, so its events are none of the chat's count — see the
    // guard noteCompactionFailure keeps for exactly this, and `awaitRoomAnswered`,
    // which holds the ask until those events have been read.
    this.compactionLadder.add(sessionId);
    this.awaitRoomAnswered(sessionId);
    try {
      await this.compact(sessionId, COMPACT_SHORT_SUMMARY);
    } catch (error) {
      // It did not work. Nothing is said here: the next merge that fails is the chat's,
      // and the ladder answers it with what it tried and what it found — except a room
      // the chat refused, which says no merge of the chat's own will change it either.
      refusedRoom = roomRefused(
        error instanceof Error ? `${error.message} ${error.stack ?? ""}` : error,
      );
    } finally {
      this.compactionLadder.delete(sessionId);
      // Held until its answer is read, except where the ask never reached a
      // compaction's record: nothing is coming for that one, and the claim must
      // not sit on this chat's next attempt.
      if (!refusedRoom) this.noteRoomAnswered(sessionId);
      this.compactionInterruptedRun.delete(sessionId);
      // A compaction that took the turn and handed it on, with no run coming of its own
      // after it — the same ending giveCompactionRoom's attempts end at. Not where the
      // ask was refused with no cut to make: nothing about the chat changed, so a line
      // about picking the turn up beside it is read as an order to work, which is a
      // chat answering the same sentence about resuming every turn, and never finishing.
      if (!refusedRoom && this.compactionResumePending.has(sessionId)) this.scheduleResumeAfterCompaction(sessionId);
    }
  }

  /**
   * Auto-compaction off for one chat, and a line saying so where pi's own
   * repeated failures are what asked for it. The switch is the chat's, shown in
   * its model controls; turning it off stops the attempts, not the chat.
   *
   * pi's switch is one switch for every chat (it is `compaction.enabled` in pi's
   * own settings file), so what one chat's failure does is leave every chat
   * without compaction, including the ones started after it — which is how a
   * chat came to run into the wall of its context and answer the portal's
   * carry-on line with a token of thinking, over and over. So the stop is
   * recorded with the model it was asked for (`noteCompactionStop`): the next
   * restart explains it in the chat rather than leaving it as a silent state of
   * pi's file, and the room that answers it (this model's keep-recent, its
   * keep-free, its Max output tokens) switches the attempts back on for exactly
   * these chats.
   *
   * `shape` names which kind of stop asked for it — `COMPACT_STOP_SUMMARY_ROOM`, a
   * summary the model could not write in one answer, twice in a row (what every chat was
   * stopped for before this method knew the other kind, and so what a chat with no record
   * of its own is read as), or `COMPACT_STOP_NO_ROOM`, a compaction that left the chat at
   * the point it is asked above again — because the two are said differently in the chat
   * and explained differently after a restart, and only the one is about a summary that
   * went wrong. What they have in common is the act, and it is this one. The kind is kept
   * with the stop (`noteCompactionStopShape`) so the two never disagree.
   */
  private async stopAutoCompaction(sessionId: string, why: string, shape = COMPACT_STOP_SUMMARY_ROOM): Promise<void> {
    const client = this.live.get(sessionId)?.client;
    if (!client) return;
    // Which sentence this chat's stop is told with, and the kind it is recorded as: one
    // pair of words for one kind.
    const notice = shape === COMPACT_STOP_NO_ROOM ? COMPACT_NO_ROOM_NOTICE : COMPACT_STOP_NOTICE;
    // What pi's file says about the switch before this chat's off is written into it:
    // pi has one switch for every chat, and this chat's off is its own pi's to keep —
    // see honorCompactionOffs, which gives the file its switch back the moment the
    // chat's off is on record. Without that, this chat's failure is every chat's
    // loss of compaction, the chats started after it included.
    const fileSaid = readCompactionSettings().enabled;
    try {
      await client.setAutoCompaction?.(false);
    } catch {
      return;
    }
    // The model this chat was on when its failure asked for the stop: the room
    // that turns the attempts back on is asked for through the model, because it
    // is the model's answer that has to write the summary. A pi that cannot say
    // its model leaves an empty key, which only the plain numbers answer.
    const modelKey = await this.modelKeyOfClient(client).catch(() => "");
    noteCompactionStop(sessionId, modelKey);
    noteCompactionStopShape(sessionId, shape);
    // The chat is off, its own pi only; the file is what every other chat reads.
    // One chat's off in the shared file is repaired when the chat's pi is saved, at
    // the portal's own start, and by the timer that tends the file — not here, and
    // not at a chat's start: a state fetch on a chat that is mid-run is a request
    // among the chat's own, and chats with a command in hand are the worst place
    // for it (a chat opened while its run is in flight waits on it).
    await this.honorCompactionOffs({ ids: [sessionId], clients: new Map([[sessionId, client]]), fileSwitch: fileSaid });
    // What the chat is told. The two kinds are not answered the same way, and the line
    // that offers the wrong remedy is the line a person reads as "what the heck is this":
    // a summary the model could not write is answered by room in the model's numbers, and
    // a compaction that left the chat where it was asked is not answered by those numbers
    // at all — what sits above them is the part of the chat no compaction reads, and no
    // pair of keeps reaches it. So the first kind keeps its offer of room, and the second
    // names where its part came from and what answers it. `why` is the measurements
    // either way; the offer is this method's, and one per kind.
    this.record(sessionId, "portal_notice", {
      text:
        shape === COMPACT_STOP_NO_ROOM
          ? `${notice}. ${why} This chat's off is its own pi's alone: pi has one switch for every chat, and the file is left the switch for every chat the portal did not stop. Turn it back on in this chat's Context card only where you mean to try again with one that reads less.`
          : `${notice} (${why}) The conversation stays over the compaction threshold, and every turn pays for an attempt that cannot work. pi has one auto-compaction switch for every chat, so this chat's off is kept on this chat's pi alone and the switch is left to every chat the portal did not stop. Compact by hand, make the chat smaller, or start a new one. The summary is written by the chat's model in one answer: give ${modelKey || "this chat's model"} room — a smaller keep-recent leaves the model less to write, a bigger keep-free compacts it sooner, and Max output tokens on its row in Settings → Providers is the room the answer has — and the chats this stopped get their compaction back. Turn the switch back on in this chat's Context card for this chat alone.`,
      warning: true,
    });
  }

  /**
   * This chat's model as pi keys its compaction numbers: "provider/model".
   * Empty when the chat's pi cannot say what it is running.
   */
  private async modelKeyOfClient(client?: PiClient): Promise<string> {
    const state = await client?.getState?.();
    return modelKeyOfState(state);
  }

  /**
   * The compaction room for every model the portal has — the arithmetic
   * `applyCompactionPlan` does for one chat's model, done for all of them at the
   * portal's start.
   *
   * Waiting for a chat to reach the wall of its context before sizing its model
   * asks the wrong thing of pi's defaults: they are one pair of numbers, read for
   * whatever window a chat happens to be on, and on the window the chats on this
   * machine run on that pair is a compaction at 87% of the window and a head
   * bigger than one of its answers — the compaction that cannot finish, and the
   * chat working at 91% with nothing compacted. Nothing about a model's size needs
   * a chat: the window and the answer are on its row, in `models.json`, the same
   * file Settings → Providers writes. So the portal sizes every model it has,
   * under its own name, before any chat is asked to hit the wall — which is what
   * reaches every chat in the portal at once, rather than the one that complained.
   *
   * A pair of plain numbers is not widened here: one pair cannot be right for two
   * windows, which is why pi scopes the number to a model at all. What is left
   * alone is the same question as everywhere else — a person's number for that
   * model, or one they took back from its card, is never written over (see
   * `modelRoomMayBeSized`). Their plain numbers are the fallback for a model
   * nobody has, and they stay their words: a model this file does not name is
   * sized at a chat's start only where nobody has tuned the plain numbers (see
   * `roomOwnership`). Says what it sized, and what cannot work, so the start can
   * say it too: the second half is the question "is this configuration going to
   * compact anything at all", which a person's own pair of numbers answers before a
   * chat has spent a run at the wall of its context finding out.
   */
  async sizeEveryModel(): Promise<{ models: string[]; faults: string[] }> {
    const providers = (readModelsJson().providers ?? {}) as Record<string, unknown>;
    const sized: string[] = [];
    const faults: string[] = [];
    for (const [providerId, entry] of Object.entries(providers)) {
      const table = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
      const list = table && Array.isArray(table.models) ? (table.models as unknown[]) : [];
      for (const listed of list) {
        const model = listed && typeof listed === "object" ? (listed as Record<string, unknown>) : null;
        const id = model && typeof model.id === "string" ? model.id.trim() : "";
        if (!id || !providerId.trim()) continue;
        const modelKey = `${providerId}/${id}`;
        // A row that names no size is sized as pi reads it: its own defaults for a
        // model that says nothing (see `PI_MODEL_WINDOW_DEFAULT` and friends).
        const window = Number(model?.contextWindow ?? PI_MODEL_WINDOW_DEFAULT);
        const answer = Number(model?.maxTokens ?? PI_MODEL_ANSWER_DEFAULT);
        // The largest part this model's own chats reported of what no compaction reads
        // (fact 7): the pair written under this model's name is read later by every chat
        // on it, so it is asked with the largest of them, and a chat opened on this model
        // later is sized below the point its own instructions and tools reach before it is
        // ever compacted — which is the state that asked for a notice, asked before it. Where
        // the largest of them answers no pair at all, that largest is not asked of this
        // model again: the pair already written under its name, asked with one of its
        // chats' own readings, stays (fact 8), and the model's own pair is what a model
        // none of whose chats has compacted gets.
        const part = modelFixedPart(modelKey);
        // The pair this model's largest reading answers, and where no reading of this
        // model's chats answers a pair at all the pair the portal last wrote under this
        // model's name — asked with one of its chats' own readings, and the only pair these
        // chats have been seen to need (fact 8) — stays in place rather than being replaced
        // by the model's own pair, which is drawn as though nothing sat above a chat's
        // conversation and is known not to answer the largest of them. The model's own pair
        // is what a model none of whose chats has compacted gets, as it was.
        const plan =
          planForModel({ contextWindow: window, maxTokens: answer }, part) ??
          (compactionPlanFor(modelKey) ? null : planForModel({ contextWindow: window, maxTokens: answer }));
        const settings = readCompactionSettings();
        if (plan && modelRoomMayBeSized(settings, modelKey, compactionPlanFor(modelKey))) {
          const room = planRoom(plan);
          const own = effectiveCompactionTokens(settings, modelKey);
          if (own.keepRecentTokens !== room.keepRecentTokens || own.reserveTokens !== room.reserveTokens) {
            await writeCompactionModelRoom(modelKey, room);
            noteCompactionPlan(modelKey, room);
          }
          sized.push(modelKey);
        }
        // What a chat on this model will actually compact on, once the write is in:
        // a person's numbers for the model are left alone, and a pair that cannot
        // work on this window is worth naming here rather than in a chat that has
        // already lost a run at the wall of its context.
        const fault = this.describeRoomFault(
          `The compaction of ${modelKey}`,
          modelKey,
          { contextWindow: window, maxTokens: answer },
          effectiveCompactionTokens(readCompactionSettings(), modelKey),
          part,
        );
        if (fault) faults.push(fault);
      }
    }
    // The pair every chat inherits is what a chat on a model this file does not name
    // reads, and there is no row to size it from: pi's own defaults for a model that
    // says nothing about itself are the only window such a chat can be read against,
    // so the plain pair is checked against that.
    const plain = readCompactionSettings();
    const plainFault = this.describeRoomFault(
      "The plain numbers every chat inherits",
      "",
      { contextWindow: PI_MODEL_WINDOW_DEFAULT, maxTokens: PI_MODEL_ANSWER_DEFAULT },
      {
        keepRecentTokens: plain.keepRecentTokens,
        reserveTokens: plain.reserveTokens,
      },
    );
    if (plainFault) faults.push(plainFault);
    return { models: sized, faults };
  }

  /**
   * Size this chat's model's compaction from the model, so the chat compacts when it
   * should and not at the wall of its context.
   *
   * pi compacts a chat above `contextWindow − compaction.reserveTokens`, and summarizes
   * everything above `compaction.keepRecentTokens`: two numbers, pi's defaults being
   * 16,384 and 20,000 for every model whatever its size. On the 131,072-token model
   * these chats run on that is a compaction at 87% of the window, and a head of 95,000
   * tokens handed to a model with a 16,384-token answer — which is the compaction that
   * cannot finish, and the chat working at 91% of its window with nothing compacted.
   * `compaction-ladder.ts` has the measurements, and the numbers they ask for.
   *
   * Written as the model's own numbers, because pi scopes compaction to a model and not
   * to a chat, and it is the model's answer that has to write the summary. So every chat
   * on this model compacts at the same point, which is what the arithmetic needs.
   *
   * Only where the numbers may be the portal's at all: see `modelRoomMayBeSized`.
   *
   * The pair is asked with this chat's fixed part where the books have one — the part of
   * its context no compaction reads, its instructions and the tools it is offered
   * (`compaction-ladder.ts`'s fact 7). It is on no model's row, and pi scopes the
   * numbers to a model, so the largest reading this model's chats reported is what the
   * pair is asked with: a pair that leaves a cut for the biggest of them leaves one for
   * all of them, and a chat sized without it is sized past the point a cut can reach —
   * which is the state a chat reached to be read as a notice, and what a chat opened on
   * a model whose chats read a big system message avoids before its first turn. Largest is
   * asked only as far as it leaves a pair, though (fact 8): where the largest reading is
   * bigger than any pair fits, this chat is asked at its own, and a chat with no reading
   * of its own keeps the pair the portal last wrote under this model's name rather than
   * being sized back to the model's own pair, which is known not to answer the largest of
   * them — see `pairAskedForChat` for that answer.
   *
   * A person who gave this model numbers of their own, or who took the portal's off
   * its card, is answered by the portal's plan only as a line saying what the numbers
   * would be (`handleContextAtWall`), never as a write over what they typed. Their
   * plain numbers are different: one pair is read for whatever window a chat happens
   * to be on, so it cannot be right for the model in hand — the model's own numbers
   * are put beside them, in the model's own name, and their plain pair stays the
   * fallback for a model the portal does not have. Nothing is said here either way:
   * see the notice at the wall, and `warnCompactionRoom`.
   */
  async applyCompactionPlan(sessionId: string, client?: PiClient): Promise<CompactionPlan | null> {
    const live = client ?? this.live.get(sessionId)?.client;
    if (!live) return null;
    const modelKey = await this.modelKeyOfClient(live).catch(() => "");
    // A chat whose pi cannot name its model has no key to be sized under: pi reads the
    // plain numbers for it, and the plain numbers are the person's to set.
    if (!modelKey) return null;
    const state = await live.getState?.().catch?.(() => undefined);
    const window = Number(state?.model?.contextWindow);
    const answer = Number(state?.model?.maxTokens);
    // What this chat's own compaction reported, and what this model's largest reported,
    // of the part no compaction reads: the pair written under the model's name is read
    // later by every chat on it, the ones with longer instructions included, so it is
    // asked with the largest reading on the books (fact 7). Where that leaves no pair,
    // the model's own pair is still what the other chats on this model get; this chat is
    // stopped and told where its own landing says no pair answers it.
    // The pair this chat is asked for — the model's largest reading where it answers, this
    // chat's own reading where it does not, and the pair already written under this
    // model's name left in place where neither reading is on the books, which is what
    // `pairAskedForChat` and fact 8 of `compaction-ladder.ts` answer (`true` says a pair
    // the portal already wrote from one of these chats' own readings is not to be
    // replaced). Nothing is written, and nothing is said, where that is the answer.
    const plan = this.pairAskedForChat(sessionId, modelKey, window, answer, true);
    // Nothing known about this model's size, a model so small that a compaction takes no
    // tokens out of it, or a model whose readings answer no pair and whose chats have been
    // sized below one: in the last of those the pair the portal last wrote — asked with the
    // own reading of one of these chats, the only pair they have been seen to need (fact 8)
    // — is left where it is rather than replaced by the model's own pair, drawn as though
    // nothing sat above a chat's conversation. Either way the portal writes no numbers, and
    // says nothing about them: the plan it does have is returned for the caller's line.
    if (!plan) return null;
    const room = planRoom(plan);
    const settings = readCompactionSettings();
    if (!modelRoomMayBeSized(settings, modelKey, compactionPlanFor(modelKey))) return null;
    const own = effectiveCompactionTokens(settings, modelKey);
    if (own.keepRecentTokens === room.keepRecentTokens && own.reserveTokens === room.reserveTokens) return plan;
    await writeCompactionModelRoom(modelKey, room);
    noteCompactionPlan(modelKey, room);
    // pi reads its settings file at its start and on a reload; this chat has just started,
    // so the numbers are in its hands before its first turn, not after it.
    await live.refreshSettings?.().catch(() => {});
    // Said nothing: a chat whose compaction works is silent about it. The numbers it
    // runs on are in pi's file, under the model's name, and that is the whole answer —
    // what a configuration does is read off the numbers in pi's file, and only a pair
    // that cannot work is worth a line in the chat (see `warnCompactionRoom`), or the
    // wall a run ended at (see `handleContextAtWall`).
    return plan;
  }

  /**
   * The one thing wrong with a pair of compaction numbers, in the words a chat or a
   * portal start can show.
   *
   * `roomShapeFor` says what a pair does, `roomFaultFor` says whether that is broken;
   * this is the third half — the sentence, with the numbers it names written as
   * thousands and the model named, and what to do about it. The shapes each say
   * what the chat ends up doing, which is the question a person asks when nothing was
   * ever taken out: a configuration that does not work is not an error, pi does its
   * job as told, and the only thing that can be noticed is what it leaves behind.
   *
   * `fixedTokens` is the part of this chat no compaction reads — its instructions and
   * the tools it is offered — where one is on the books (`chatRoomPart`). It is the
   * eighth shape, and the one the numbers cannot answer: the part is not in a pair of
   * numbers, so a chat whose part is at the point it is asked above has no cut whatever
   * its keep is, and the sentence names where the part came from rather than a slider.
   *
   * `subject` is the noun the line is about — this chat's compaction, a model's, the
   * plain numbers every chat inherits — and whose the numbers are says where they are
   * changed, which is the other half a person needs: a pair of their own is never
   * written over, so a line that could fix it silently is the wrong answer there.
   */
  private describeRoomFault(
    subject: string,
    modelKey: string,
    size: { contextWindow: number; maxTokens: number },
    room: { keepRecentTokens: number; reserveTokens: number },
    fixedTokens = 0,
  ): string | null {
    const fixed = Math.max(0, Math.floor(Number.isFinite(fixedTokens) ? fixedTokens : 0));
    const shape = roomShapeFor(size, room, fixed);
    const fault = roomFaultFor(shape);
    if (!shape || !fault) return null;
    const why = this.roomFaultWords(shape, fault);
    const parts = this.describeRoomParts(size, modelKey, fixed);
    return `${subject} cannot work as configured: ${why}. ${parts.fit} ${parts.where}`;
  }

  /**
   * The part of a chat's context that no compaction reads — its instructions and the
   * tools it is offered — as the books have it: this chat's own reading, and its
   * model's largest. 0 is neither has one: a chat before its first compaction, or a
   * model none of whose chats has compacted. The larger of the two is what the pair of
   * numbers is asked with, because pi scopes a pair to a model and that pair is read
   * later by every chat on it, the ones with bigger instructions included: a pair that
   * leaves a cut above the largest part leaves one above all of them, and one sized
   * without the part at all is sized past the point a cut can reach. It is not on a
   * model's row in Settings → Providers, and no compaction setting names it, so it is
   * read out of a compaction's own landing and kept here — see `fixedPartOf` and
   * `compaction-ladder.ts`'s fact 7. It is the largest, and largest is not what every chat
   * is asked with: where it answers no pair, the plan call sites ask this chat's own
   * reading after it (`chatFixedPart`), which is fact 8 of that file.
   */
  private chatRoomPart(sessionId: string, modelKey: string): number {
    return Math.max(chatFixedPart(sessionId), modelFixedPart(modelKey));
  }

  /**
   * The pair of compaction numbers to write, or to say, for a chat on a model: the pair
   * asked with the largest reading on the books that leaves one (`chatRoomPart`, fact 7),
   * this chat's own reading where that largest is larger than any pair fits (fact 8: a
   * model's largest reading answers nothing of the chats that read less), and the model's
   * own pair, asked with nothing above a chat's conversation, only where no reading of
   * either exists — a model none of whose chats has compacted. Where the model's readings
   * answer nothing, this chat has none of its own on the books, and a pair was already
   * written under this model's name, nothing is returned where `heldPairMayStay` is set:
   * that pair was asked with one of these chats, it is the only pair they have been seen
   * to need, and a chat opened on this model later is not sized back past the point a cut
   * can reach — the state eleven sessions on this machine's model were measured in, each
   * of them sized by a reading larger than any pair fits before it had read anything of
   * its own, and each paying a compaction that took a few thousand out of a context it
   * had only just been asked above. Null is also what a chat at a part no pair answers
   * gets: nothing is written for it, and its own landing is the thing worth saying.
   */
  private pairAskedForChat(sessionId: string, modelKey: string, window: number, answer: number, heldPairMayStay = false): CompactionPlan | null {
    if (!Number.isFinite(window) || !Number.isFinite(answer)) return null;
    const size = { contextWindow: window, maxTokens: answer };
    const widest = planForModel(size, this.chatRoomPart(sessionId, modelKey));
    if (widest) return widest;
    const own = chatFixedPart(sessionId);
    if (own > 0) return planForModel(size, own);
    if (heldPairMayStay && compactionPlanFor(modelKey)) return null;
    return planForModel(size);
  }

  /**
   * What one pair of compaction numbers does to a model's window, in the middle of a
   * sentence: the shape's own words, with its numbers named. `fixedTokens` is this
   * chat's part no compaction reads, where the books have one: it is what sits above
   * the reach of the pair, and the words for that shape name it.
   *
   * `describeRoomFault` is this clause plus the numbers that would work and where they
   * are changed; a chat whose run ended at the wall of its context wants the clause
   * alone, because it is not offering a plan for the person to type — it is writing one
   * now. So the three parts are kept apart here rather than guessed at by the caller:
   * `roomFaultFor` chose the shape, these are the words for it, and the caller says
   * which of them it has.
   *
   * `fixed-part-at-the-point` is the part at the point itself, and there is no pair to
   * describe beside it, so the part is named. `nothing-left-to-cut` is the keeps and a
   * document come to more than the point, which is a pair's own fault — and where that
   * pair was read of a chat's part, the clause says so beside it: a part that large is
   * what closed the gap, and a person reading the line has no other way to find the half
   * of their window that is not conversation. A pair read without a part keeps its own
   * words, and claims nothing about one.
   */
  private roomFaultWords(shape: RoomShape, fault: RoomFault): string {
    return ({
      "fixed-part-at-the-point": `this chat is given ${tokensOf(shape.fixedPartTokens)} of the ${tokensOf(shape.contextWindow)}-token window before a word of its conversation — ${Math.round((shape.fixedPartTokens / shape.contextWindow) * 100)}% of it, its project's own instructions and the tools it is offered. No compaction reads any of that, so its conversation, its two keeps and its summary have ${tokensOf(shape.conversationRoomTokens)} between them: no pair of keep-recent and keep-free numbers leaves a cut above the part, so a chat from here fills its window and is never compacted`,
      "keeps-free-the-whole-window": `it keeps ${tokensOf(shape.reserveTokens)} free at the top of a ${tokensOf(shape.contextWindow)}-token window: a chat fills its context before pi asks for a compaction, which is where it stops with nothing compacted`,
      "keeps-past-its-point": `it keeps ${tokensOf(shape.keepRecentTokens)} word for word of a ${tokensOf(shape.contextWindow)}-token window and asks for a compaction only above ${tokensOf(shape.triggersAtTokens)}: pi never reaches the point it would summarise from, so nothing is ever compacted`,
      "compacts-at-the-wall": `it asks for a compaction only above ${tokensOf(shape.triggersAtTokens)} (${shape.triggersAtPercent}% of a ${tokensOf(shape.contextWindow)}-token window): a chat is at the wall of its context before that point, which is where it stops instead of being compacted`,
      "head-too-small": `it leaves only ${tokensOf(shape.headTokens)} tokens of conversation to write about, and the document written about that is ${tokensOf(shape.summaryWantedTokens)}, longer than the head: a compaction takes nothing out of the chat`,
      "walks-to-the-cap": `it leaves a compaction that works, and a chat that gets there is left at ${tokensOf(shape.landsAtTokens)} — its keep with the ${tokensOf(shape.carriedSummaryTokens)} of summary it now carries beside it — and the next compaction is asked for before the chat has written that again: a summary at ${tokensOf(shape.maxTokens)} is one answer's whole length, so the next one has nothing to add and stops in the middle`,
      "nothing-left-to-cut": `it keeps ${tokensOf(shape.keepRecentTokens)} word for word, and that keep is counted twice against ${tokensOf(shape.triggersAtTokens)} where it compacts — the last compaction's kept stretch, and this one's — with the summary that compaction left beside them${shape.fixedPartTokens > 0 ? `, and this chat is given ${tokensOf(shape.fixedPartTokens)} of that window — ${Math.round((shape.fixedPartTokens / shape.contextWindow) * 100)}% of it — before a word of its conversation, its instructions and the tools it is offered, which no compaction reads, so its keeps, its summary and its head share only ${tokensOf(shape.conversationRoomTokens)}` : ""}, so what a chat could add since its last compaction is never enough for a cut to exist and nothing is ever compacted`,
      "summary-wont-fit": `it leaves a head of ${tokensOf(shape.headTokens)} of conversation to write into one summary while this model's answer is ${tokensOf(shape.maxTokens)} tokens, and a head that big has been seen written up at ${tokensOf(shape.summaryWantedTokens)}: the summary does not fit one answer, so compaction stops in the middle and the chat keeps its whole context`,
    })[fault];
  }

  /**
   * The other two parts of that sentence: the numbers that would work for a model's size,
   * offered only when a pair of them works, and where such a pair is changed.
   *
   * Kept apart from the words for a shape, and returned in two pieces, so a caller may
   * use either half alone: a chat whose run ended at the wall of its context names the
   * trouble its own numbers cause and then writes the pair it is allowed to write, so
   * the sentence about where a person would type them is not that chat's answer.
   */
  private describeRoomParts(
    size: { contextWindow: number; maxTokens: number },
    modelKey: string,
    fixedTokens = 0,
  ): { fit: string; where: string } {
    const fixed = Math.max(0, Math.floor(Number.isFinite(fixedTokens) ? fixedTokens : 0));
    const plan = planForModel(size, fixed);
    const planWorks = plan && !roomFaultFor(roomShapeFor(size, planRoom(plan), fixed));
    const fit = planWorks
      ? `The numbers that work for this size are keep-recent ${tokensOf(plan.keepRecentTokens)}, keep-free ${tokensOf(plan.reserveTokens)}: it compacts above ${tokensOf(plan.triggersAtTokens)} (${plan.triggersAtPercent}% of the window), writes ${tokensOf(plan.headTokens)} into one summary, and lands at ${tokensOf(plan.landsAtTokens)}.`
      : `No pair works for a ${tokensOf(size.contextWindow)}-token window with a ${tokensOf(size.maxTokens)}-token answer${fixed > 0 ? ` — and this chat is given ${tokensOf(fixed)} of that window before a word of conversation, so no pair has a head to ask for at all` : ``}: a summary of what its own size leaves to write about is longer than one answer.`;
    const owner = roomOwnership(readCompactionSettings(), modelKey, compactionPlanFor(modelKey));
    const where =
      owner === "person-model"
        ? `Those numbers are this model's own — this chat's Context card, or the model's row under Settings → Providers — and nothing the portal computes writes over them.`
        : owner === "person-plain"
          ? `They are the plain numbers every chat inherits; a model's own numbers — this chat's Context card, or the model's row under Settings → Providers — are what a window this big needs.`
          : `The portal owns these numbers, so a pair that cannot work here means the model's row under Settings → Providers says a window or an answer that does not add up.`;
    return { fit, where };
  }

  /**
   * A chat whose compaction cannot work says so at its start, before its first answer.
   *
   * `handleContextAtWall` says the same fact when a run ends with the context at 88% of
   * the window — after the fact, and only after a run has been spent. The pair a chat
   * compacts on is known before its first turn: the model's window and answer are on
   * its row, or on what its pi reports, and which of the two numbers a chat reads is
   * in pi's file. So the same arithmetic is read here, and said here, before a chat
   * starts working with nothing that will ever be taken out of its context — and the
   * case it exists for is a pair the portal will not fix by itself: a person's numbers,
   * in the card or plain in pi's file, are theirs and nothing writes over them, so a
   * chat running on a pair that cannot work would otherwise say nothing anywhere.
   */
  private async warnCompactionRoom(sessionId: string, client: PiClient): Promise<void> {
    const state = await client.getState?.().catch?.(() => undefined);
    // A chat whose pi cannot say its model's size has nothing to be read against:
    // the numbers it runs on may belong to any window, and a line about a pair being
    // wrong for a 128,000-token one would be a guess. (A model whose *row* says
    // nothing is not this case: pi reads its own defaults for it, and the portal
    // sizes such a row at its start — see `sizeEveryModel` and `PI_MODEL_WINDOW_DEFAULT`.)
    const window = Number(state?.model?.contextWindow);
    const answer = Number(state?.model?.maxTokens);
    if (!Number.isFinite(window) || !Number.isFinite(answer)) return;
    // A chat whose compaction is switched off has its own line, naming the room that
    // answers it; a second one about numbers it is not using is one too many.
    if (!readCompactionSettings().enabled) return;
    const modelKey = await this.modelKeyOfClient(client).catch(() => "");
    // The part of this chat no compaction reads, where one of its own has reported one:
    // the shape read here is the shape this chat is in, and the numbers offered are the
    // pair for a chat of that part (fact 7). A chat none has compacted has nothing on the
    // books and is read as it was, by its pair alone.
    const part = this.chatRoomPart(sessionId, modelKey);
    const text = this.describeRoomFault(
      "This chat's compaction",
      modelKey,
      { contextWindow: window, maxTokens: answer },
      effectiveCompactionTokens(readCompactionSettings(), modelKey),
      part,
    );
    if (!text) return;
    // One line per model, not per chat: the numbers are the model's, and forty chats
    // on one model would otherwise say the same thing forty times.
    const said = modelKey || sessionId;
    if (this.compactionRoomSaid.has(said)) return;
    this.compactionRoomSaid.add(said);
    this.record(sessionId, "portal_notice", { text, warning: true });
  }

  /**
   * A run that ends with the chat at the wall of its context, said in the chat.
   *
   * The question behind this is "why were we still working with the context at 91%?": a
   * chat that settles there has a compaction behind it that did not land and one ahead of
   * it that will not, and nothing in its transcript says so — the person sees a chat that
   * is slow, answers in a token of thinking, and stops. So the line names the share, the
   * numbers the chat is compacting on, and whose they are; where the portal owns the
   * numbers it does not stop at saying, it sizes the model (see `applyCompactionPlan`),
   * and the line names the trouble the pair it was on caused, the numbers that took
   * their place, and what to do with the turn that stopped there. Where the numbers
   * were already this model's nothing is written, and the line above about the run
   * that stopped is the whole answer.
   */
  private async handleContextAtWall(sessionId: string, client: PiClient): Promise<void> {
    const stats = await client.getStats?.().catch?.(() => undefined);
    const percent = stats?.contextUsage?.percent;
    const window = Number(stats?.contextUsage?.contextWindow);
    if (typeof percent !== "number" || !Number.isFinite(percent)) return;
    if (percent < CONTEXT_AT_WALL_PERCENT) {
      this.contextWallSaid.delete(sessionId);
      return;
    }
    const said = this.contextWallSaid.get(sessionId);
    if (said !== undefined && percent < said + 5) return;
    this.contextWallSaid.set(sessionId, percent);

    const modelKey = await this.modelKeyOfClient(client).catch(() => "");
    const state = await client.getState?.().catch?.(() => undefined);
    const answer = Number(state?.model?.maxTokens);
    // What sits above this chat's conversation on this chat's own reading, where a chat
    // reported one: the pair written and the pair named are asked with it, and the shape
    // The pair this chat is asked for, as above. Where no reading of this chat answers a
    // pair and the model's largest is left holding one asked at a shorter chat, no pair is
    // named here: the chat is at the wall on its own part, and the line below says that
    // the room it has is its own.
    const plan = this.pairAskedForChat(sessionId, modelKey, window, answer, true);
    const planNames = plan
      ? `keep-recent ${tokensOf(plan.keepRecentTokens)}, keep-free ${tokensOf(plan.reserveTokens)}: it compacts above ${tokensOf(plan.triggersAtTokens)} (${plan.triggersAtPercent}% of the window), writes ${tokensOf(plan.headTokens)} into one summary, and lands at ${tokensOf(plan.landsAtTokens)}`
      : "";

    // The numbers are nobody's, and the chat is at the wall on them: that is the state
    // the sizing exists for. It is worked here, and said — the chat has just spent a run
    // at the top of its window, and a person reading its transcript wants to know that
    // the room arrived and what the new pair does, not that a line was skipped. Where
    // the numbers were already this model's, nothing was written and there is nothing
    // new to say: the line above, about the run that stopped, is the whole answer.
    if (plan && modelKey && roomOwnership(readCompactionSettings(), modelKey, compactionPlanFor(modelKey)) === "plan") {
      const before = effectiveCompactionTokens(readCompactionSettings(), modelKey);
      const sized = await this.applyCompactionPlan(sessionId, client).catch(() => null);
      const after = effectiveCompactionTokens(readCompactionSettings(), modelKey);
      if (after.keepRecentTokens !== before.keepRecentTokens || after.reserveTokens !== before.reserveTokens) {
        // What the numbers the chat was on do to this window, in the words for the shape
        // they make — the reason a run was spent at the top of a window at all. A pair
        // that makes no shape is a pair that works: the chat filled its window between
        // compactions, and only the fact that it is at the wall is worth naming there.
        const shape = roomShapeFor({ contextWindow: window, maxTokens: answer }, before);
        const fault = shape ? roomFaultFor(shape) : null;
        const because = shape && fault ? ` Its compaction cannot work as configured: ${this.roomFaultWords(shape, fault)}.` : "";
        this.record(sessionId, "portal_notice", {
          text: `This chat ends its run at ${Math.round(percent)}% of ${modelKey}'s ${tokensOf(window)}-token window.${because} The portal has written this model's own numbers where they are its to write — keep-recent ${tokensOf(after.keepRecentTokens)}, keep-free ${tokensOf(after.reserveTokens)}, under ${modelKey}'s name in pi's settings file, which this chat has just read. That pair asks for a compaction above ${tokensOf(plan.triggersAtTokens)} (${plan.triggersAtPercent}% of the window) and leaves a chat that gets there at ${tokensOf(plan.landsAtTokens)}, so it works ${tokensOf(plan.progressTokens)} of conversation between one compaction and the next. The turn that stopped at the wall is not coming back on its own: ask the question again, or start a new chat.`,
          warning: true,
        });
        return;
      }
      // The numbers are already this model's, and the chat is still at the wall on a
      // pair that works: its compactions are the ladder's to answer, and its own line
      // says what happened there. Nothing new about the numbers is worth a line here.
      if (sized) return;
    }
    const where =
      plan && modelKey && roomOwnership(readCompactionSettings(), modelKey, compactionPlanFor(modelKey)) === "person-plain"
        ? `The portal has put this model's own numbers beside your plain pair, and the chat is compacting on those; your plain numbers are unchanged, and they stand for a model the portal does not have. Type either of the model's in this chat's Context card and the portal leaves them yours.`
        : `They are yours to type in this chat's Context card.`;
    this.record(sessionId, "portal_notice", {
      text: plan
        ? `This chat ends its run at ${Math.round(percent)}% of ${modelKey || "its model"}'s ${tokensOf(window)}-token window, compacting on keep-recent ${tokensOf(effectiveCompactionTokens(readCompactionSettings(), modelKey).keepRecentTokens)} and keep-free ${tokensOf(effectiveCompactionTokens(readCompactionSettings(), modelKey).reserveTokens)} — that leaves it a head bigger than one of its answers can write, which is why it is working here with nothing compacted. The numbers that fit this model are ${planNames}. ${where}`
        : `This chat ends its run at ${Math.round(percent)}% of ${modelKey || "its model"}'s ${tokensOf(window)}-token window. No compaction numbers fit this model as it is set: a summary of what its window leaves to write about is longer than one of its answers. Max output tokens, and the context window, are on its row in Settings → Providers.`,
      warning: true,
    });
  }

  /**
   * The stops left over from before the portal restarted, said where they were
   * earned. pi's switch is off in its own file and nothing of the chat shows it:
   * a chat reopened after a restart answers with a token of thinking and looks
   * broken, with the reason sitting in a file the person has no reason to open.
   * One line per chat the portal stopped, each naming the room that answers it.
   */
  /**
   * The stops left over from before the portal restarted, said where they were
   * earned, and the damage of the switch they wrote taken back.
   *
   * A stop is a write to pi's one compaction switch, which every chat reads, so what
   * a chat that restarted leaves behind is pi's file saying off: every chat opened
   * from now on starts without compaction, runs to the wall of its context, and
   * answers the portal's carry-on line with a token of thinking. The record of each
   * stop is the portal's own hand on that file, so the portal takes it back: the
   * switch is given to the file, each chat told off is put back off on its own pi,
   * and each is told in its own transcript why it is off and what turns it back.
   * A chat opened later takes the file, which now reads on, and the record applies
   * its off when it starts (see register / honorCompactionOffs).
   */
  explainCompactionStops(): number {
    const stops = compactionStops();
    let said = 0;
    for (const stop of stops) {
      // A chat that has been deleted has no transcript to explain itself in,
      // and its record goes with it.
      if (!getSession(stop.sessionId)) continue;
      // The model a chat whose pi cannot name it is recorded with a marker: the
      // line says "this chat's model", and only the plain numbers answer it.
      const model = compactionStopModel(stop.modelKey);
      // Which stop this chat's off is: a summary the model could not write in one
      // answer, or a compaction that left the chat where it was asked again (a chat
      // with no kind of its own is the one every portal stopped chats on before).
      const noRoom = compactionStopShape(stop.sessionId) === COMPACT_STOP_NO_ROOM;
      const cause = noRoom
        ? "a compaction there left the chat at the point its own numbers ask above again"
        : "its compaction failed twice in a row";
      // What answered the stop, and what answers it now: the two kinds are not answered
      // by the same room. A summary the model could not write in one answer is answered by
      // room in the model's numbers — its keep-recent, its keep-free, its Max output
      // tokens. A compaction that left the chat at the point it is asked above is not: no
      // pair of keeps reaches the part of the chat sitting above the conversation, so what
      // is named here is where that part comes from, and the part this chat's own
      // compaction reported is read out of the books.
      const part = chatFixedPart(stop.sessionId);
      const remedy = noRoom
        ? `What answers it is not these numbers: this chat was given ${part > 0 ? `${tokensOf(part)} tokens of ` : ""}its own instructions and the tools it is offered before a word of its conversation — no compaction reads any of that, and no pair of keep-recent and keep-free numbers has a cut above it. A chat that reads less — a new one, or one in a project whose instructions are shorter, the AGENTS.md in its folder — is what makes room.`
        : `Give${model ? ` ${model}` : " this chat's model"} room in this chat's Context card, or Max output tokens on its model's row in Settings → Providers, and the chats this stopped get their compaction back.`;
      this.record(stop.sessionId, "portal_notice", {
        text: `Auto-compaction is off for this chat: the portal stopped it here, after ${cause}${model ? ` (${model})` : ""}. pi's switch is one switch for every chat, so your chat's stop left every chat without compaction; the portal has given the switch back, and this chat keeps its off. ${remedy}`,
        warning: true,
      });
      said++;
    }
    // The switch left in pi's file is the portal's own doing: every chat told off is
    // put back off on its own pi, and the file is given the switch back for every
    // chat nobody told off. Nothing is said here; the chats above are.
    if (said) void this.honorCompactionOffs({ fileSwitch: true });
    return said;
  }

  /**
   * The chats whose stop the room just given answers: their compaction is turned
   * back on, and each is told in its own transcript that it is. Only the chats
   * that are open have a pi to ask; a chat opened later takes pi's settings file,
   * which the caller has just switched back on with the room.
   */
  async resumeStoppedCompaction(sessionIds: string[], modelKey: string): Promise<number> {
    let on = 0;
    for (const sessionId of sessionIds) {
      const client = this.live.get(sessionId)?.client;
      if (!client) continue;
      try {
        await client.setAutoCompaction?.(true);
      } catch {
        continue;
      }
      on++;
      // The room that answers a stop is the remedy its notice offered, and the chat may be
      // stopped again on different numbers: its next no-room state earns its own line, so
      // the one per chat is one per stop the portal has not answered (see `roomNeverWon`).
      this.roomNeverWon.delete(sessionId);
      this.record(sessionId, "portal_notice", {
        text: `Auto-compaction is back on for this chat: ${modelKey || "its model"} was given room, and this is one of the chats the portal stopped. If the summary still cannot be written in one answer it will say so again, and stop trying: the room that answers it is this model's keep-recent (less to write), its keep-free (compacted sooner) and its Max output tokens (the room one answer has).`,
        warning: false,
      });
    }
    return on;
  }

  /**
   * What one answer gets in this chat's model, kept for the cut-off test at a run's end.
   *
   * Asked at the run's start, where a model's answer has one limit for the whole of it.
   * An answer's token count means nothing on its own: 987 of them is a cut-off answer for
   * a model allowed 900 and a full context for a model allowed 16,384. Where the executor
   * cannot say (a container's pi, an older one), the limit is dropped and the answer's own
   * shape is what the test uses.
   */
  private noteOutputLimit(sessionId: string, client: PiClient): void {
    // A pi that cannot say its state (a container's, an older one, a stand-in in a test)
    // is answered with no limit, not with a throw: this runs at the start of every run.
    const asked = client.getState?.() ?? Promise.resolve(undefined);
    void asked
      .then((state) => {
        const limit = state?.model?.maxTokens;
        if (typeof limit === "number" && limit > 0) this.modelOutputLimit.set(sessionId, limit);
        else this.modelOutputLimit.delete(sessionId);
        // The answer's limit is all this fetch is for. The compaction switch is not
        // tended here: a state fetch at a run's start is a request among the run's own,
        // and the shared switch does not need tending at a moment this hot — the portal's
        // start, its saving of a chat's settings and its timer cover it. See
        // honorCompactionOffs and tendCompactionSwitch.
      })
      .catch(() => this.modelOutputLimit.delete(sessionId));
  }

  /**
   * Whether an answer that stopped on `length` was cut off in mid-work.
   *
   * A model that stopped having written all of the output it was allowed is cut off
   * mid-sentence: what it was writing is there, and the carry-on takes it up where it
   * stopped. A model that stopped having written a fraction of that is out of room in the
   * other direction — pi calls that shape recoverable length and gives it a compact and a
   * retry, not a continuation: the context leaves the model no room to answer at all, so
   * the carry-on is answered by a new answer that stops the same way, and the chat shows
   * the same line again. What pi does for that shape is the chat's compaction, which the
   * portal says and acts on separately (see noteCompactionFailure).
   *
   * The comparison needs both of its numbers. A model's limit is absent where the
   * executor cannot say (a container's pi, an older one); a message's own count is absent
   * where the provider reports none, and `usage.output` is then 0 — which is not an answer
   * that spent 16,384 tokens, it is a measurement that never happened. Read as a
   * measurement, that shape says the context is full, and a chat cut off mid-sentence
   * loses the carry-on it needs. Where either number is missing, the answer's own shape is
   * the test.
   */
  private answerWasCutOff(answer: CutOffAnswer, limit: number): boolean {
    if (limit > 0 && answer.output > 0) return answer.output >= limit;
    // Measured on the answer's own shape: an answer in hand carries on, a message that
    // wrote only thinking carries on nothing.
    return answer.wrote;
  }

  /**
   * A run that ended on `length` and is not being carried on, said once: the chat's last
   * line is why it stopped and what would give it room, not the carry-on sentence.
   */
  private noteCutOffEnd(sessionId: string, answer: CutOffAnswer, limit: number, carries: number): void {
    // The same test the carry-on used, run again on the answer in hand: an answer
    // that stopped with its output spent is one whose carries ran out, and an
    // answer that stopped short of it is the context leaving the model no room.
    if (this.answerWasCutOff(answer, limit)) {
      this.record(sessionId, "portal_notice", {
        text: `The answer stopped at its output limit ${carries + 1} times in a row, so the run was left as it is. Give this chat more room in Max output tokens, on its model's row in Settings → Providers, or ask for the work in smaller pieces.`,
        warning: true,
      });
      return;
    }
    const room = limit > 0 && answer.output > 0 ? ` It wrote ${tokensOf(answer.output)} ${answer.output === 1 ? "token" : "tokens"}, where one answer gets ${tokensOf(limit)}.` : "";
    const where = answer.wrote ? "in the middle of its answer" : "in the middle of its thinking, without writing an answer";
    this.record(sessionId, "portal_notice", {
      text: `The model stopped ${where}.${room} That is the chat's context being full, not its answer running out: a carry-on is answered the same way, so none was sent. Start a new chat, give this one's window room in the Context card, or compact it while what it has to summarise fits one answer.`,
      warning: true,
    });
  }

  /**
   * A run that ended with only its thinking, and is not being carried on: said once,
   * where the person sees the chat end, so the chat's last line is why it stopped and
   * not the carry-on that stopped the same way.
   *
   * This end is the model choosing to conclude a turn it wrote nothing of — the shape
   * that reads as a chat finishing something it never answered, and, on a Task, as an
   * attempt that failed over work still in hand. It is not the shape
   * `noteCutOffEnd` says: nothing here says the context was full — the model had room
   * and stopped anyway — so the line names the turns spent and what the person can do.
   */
  private noteSilentEnd(sessionId: string, carries: number): void {
    this.record(sessionId, "portal_notice", {
      text: `The model ended its turn ${carries + 1} times in a row having written only its thinking — no answer, and no work asked for — so the run was left as it is. Say the ask again, or try another model.`,
      warning: true,
    });
  }

  /**
   * A run whose answer wrote the tool call it wanted as markup, and is not being
   * carried on: said once, in the same shape as the other ends, naming what the
   * model did rather than what the model ran out of.
   */
  private noteToolTextEnd(sessionId: string, carries: number): void {
    this.record(sessionId, "portal_notice", {
      text: `The model wrote the tool call it wanted as text ${carries + 1} times in a row, which asks for nothing, so the run was left as it is. The work is unfinished where it stopped; ask it again, or try another model.`,
      warning: true,
    });
  }

  /**
   * A run whose answer came back errored with nothing there to write it, and is not
   * being carried on: said once, with what the model said last, so the chat's last
   * line names the engine or the provider rather than reading as the work ending.
   */
  private noteModelErrorEnd(sessionId: string, errorMessage: string, carries: number): void {
    const said = errorMessage ? ` Its last answer said: ${plainFailure(errorMessage)}` : "";
    this.record(sessionId, "portal_notice", {
      text: `The model's answer failed ${carries + 1} times in a row${said}. That is the model or the engine behind it not being there, not the work ending, so the run was left as it is. Start it again once the engine is back, or choose another model.`,
      warning: true,
    });
  }

  /**
   * Send the message that carries an unfinished turn on in the same session.
   *
   * Four ends of a run leave a turn in hand that nothing resumes by itself: a
   * compaction that caught the run mid-turn (pi stops it and goes quiet), a run
   * that ended with the model out of output tokens mid-answer, a turn that ended
   * having written nothing of its answer, and a turn whose answer came back with
   * the model or the engine behind it not there to answer. All four mark the
   * session idle and let the run go; this is what sends the message that picks the
   * turn back up, so the work keeps its context instead of the queue launching a
   * fresh session that starts the Task again from nothing.
   *
   * Deferred to the next turn of the event loop so the compaction has fully
   * unwound first: compact() still marks the session idle on the way out, and a
   * prompt started inside that unwind would be invisible to it. A `waitMs` holds
   * the ask longer than that, for the ends whose reason says the answer is not
   * there yet — a rate limit's own window, an engine that has to be restarted by
   * the next request — and the gap is held the same way either: the session reads
   * idle with the room kept and the attempt left open until the carry lands.
   * Fired once, when compaction_end reported pi will not resume the turn itself.
   * The ntfy alert for the aborted run's idle is suppressed separately — the
   * resumed turn ends naturally, and only that end is announced.
   */
  private scheduleResumeAfterCompaction(
    sessionId: string,
    resumeText = "Compaction detected, resume where you left off if needed.",
    resume: ResumeKind = "compaction",
    waitMs = 0,
  ): void {
    const send = (): void => {
      // Cancelled in the meantime — a Stop, the pi going away, or the turn
      // already carrying on — so nothing is coming to pick the turn up, and the
      // room was let go at the same time: going on here would start a run nobody
      // asked for.
      if (!this.compactionResumePending.has(sessionId) && !this.cutOffResumePending.has(sessionId)) return;
      // Never into a run that is going: pi queues it into that run, where the
      // model reads it as an order to work, which is how a chat comes to answer
      // the same "resume where you left off" every turn and never finish. A run
      // has its own end to be decided at, and the marker waits for it.
      if (this.inRun.has(sessionId)) return;
      const live = this.live.get(sessionId);
      if (!live || this.stopping.has(live.client)) {
        // No pi to resume into: the pending marker is all that keeps the room
        // held, so drop it here or the queue would wait on nothing.
        this.clearResumePending(sessionId);
        return;
      }
      void this.prompt(sessionId, resumeText, { resume }).then(
        (sent: boolean) => {
          if (sent) return;
          // A Stop got there first and the line never went: prompt() says so by
          // answering false, not by throwing, and writes the line in the chat as
          // not sent. Left pending, the marker keeps the room held for a resume
          // that will not come, and the next compaction's record arms it again —
          // which is how a chat the person had stopped went on answering the
          // same "resume where you left off" and never carried on. 11 November,
          // at 12:35:59.576 beside a compaction stopped at 12:36:12.904, is that
          // order. The resume will not come: the same end as the failure below.
          this.clearResumePending(sessionId);
        },
        (e) => {
          // Held behind another room-holder under the single-active setting: the
          // queue starts it once the room frees, so this is not a failure.
          if (e instanceof PromptQueuedForSingleActive) return;
          console.error(`[portal] could not carry an unfinished turn on: ${e.message}`);
          // The resume will not come: the turn is over as far as we know, so the
          // room stops being held and the attempt settles like any ended run.
          this.clearResumePending(sessionId);
        },
      );
    };
    if (waitMs > 0) setTimeout(send, waitMs).unref();
    else setImmediate(send);
  }

  /**
   * Push a change to pi's settings file into every session already open.
   *
   * Without this, tuning compaction would apply to sessions started later and
   * to nothing you can currently see. Failures are swallowed per session: one
   * client that cannot reload is not a reason to fail the save.
   */
  async refreshSettings(): Promise<number> {
    const live = [...this.live.values()];
    const done = await Promise.all(
      live.map((s) =>
        s.client
          .refreshSettings?.()
          .then(() => true)
          .catch(() => false) ?? Promise.resolve(false),
      ),
    );
    // A reload is pi reading its own file, and its file has one compaction switch for
    // every chat: a chat told off — by its person, or by the portal's stop — comes back
    // on under them with the reload. Put back off, before the count is reported.
    await this.honorCompactionOffs();
    return done.filter(Boolean).length;
  }

  /**
   * The chats told to keep their auto-compaction off, put back off on their own pi,
   * with pi's file left the switch for every chat nobody told off.
   *
   * Two records say a chat is to be off: the person's own move on the switch
   * (`compaction_choice`), and the portal's stop after its compaction failed twice
   * (`compaction_stop`, see stopAutoCompaction). Both are made on one chat and land
   * in one place: pi has one auto-compaction switch for every chat — `compaction.enabled`
   * in its own settings file — and `setAutoCompaction` on one chat is a write to that
   * file. Left to itself, one chat's off leaves every chat started after it without
   * compaction, which is how a chat came to run into the wall of its context and answer
   * the portal's carry-on line with a token of thinking, over and over; and a room
   * given to some other chat — written to the same switch, because pi has no other —
   * switches this chat's compaction on under the person who turned it off, or resumes
   * the attempts the portal stopped.
   *
   * So each chat is put off on its own pi (which is its own copy of the settings, and
   * the only place one chat can be told), and the file is given the switch back: that
   * value is every chat nobody told off, and every chat started later. One switch is
   * all pi has; this is the whole of what can be done with it.
   *
   * The same pass carries the other direction, which is the half that matters for the
   * chats nobody stopped: a chat that starts while the file reads off takes that off for
   * its own, runs to the wall of its context and answers with a token of thinking. The
   * file gets off written into it by the chats the portal stops — and by a stopped
   * chat's own pi, which saves the whole file (its in-memory off included) every time
   * anything else in it moves: a thinking level, a model, a retry switch. So a chat in
   * scope whose pi reads compaction off, and which nothing on the books says is its
   * own, is put back on, and the file is repaired with it. A portal that reads compaction
   * off with nothing on the books is a portal whose own hand is on that file; the file
   * is not the place a per-chat off can live, so it is kept on.
   *
   * Only a chat whose pi disagrees with its record is written, because every write of
   * the switch goes to the shared file. The moments a chat's own off is lost are all
   * covered: a chat reopened reads pi's file, a settings reload is pi reading that file
   * again, and a reload between two steps of a run is answered by the state read at the
   * run's start (see noteOutputLimit).
   */
  async honorCompactionOffs(opts: { ids?: string[]; fileSwitch?: boolean; clients?: Map<string, PiClient> } = {}): Promise<number> {
    const off = new Set([...chatsWithCompactionOffByChoice(), ...compactionStops().map((s) => s.sessionId)]);
    // The chats to put back off, and the pi to put it on. A chat being started is not
    // in `live` yet, so its caller hands the pi it has along — or the record has
    // nothing to be applied to. A chat with no record to apply is nothing to write,
    // and the file below is still owed its switch: one chat's off is the file's off,
    // and the file is every chat's.
    const clients = opts.clients ?? new Map([...this.live].map(([id, s]) => [id, s.client]));
    // Every chat in scope, not only the ones with a record: an off a chat reads out of
    // the file with no record behind it is the file's off, and that chat is the one
    // paying for it.
    const ids = opts.ids ?? [...clients.keys()];
    // What the switch in pi's file says before any of this chat's own off is written
    // into it: that is what every other chat, and every chat started later, is owed.
    // Asked for by the caller that writes the switch itself (a chat's card calls
    // setAutoCompaction, which is a write to pi's file, before it asks for this), and
    // by the portal's own repair of a file it left off (see repairCompactionSwitch).
    // Left out elsewhere, so a chat's start and a chat's reload never take the switch
    // out of the file on their own.
    const fileSaid = opts.fileSwitch ?? readCompactionSettings().enabled;
    let done = 0;
    for (const id of ids) {
      const client = clients.get(id);
      if (!client) continue;
      try {
        const state = await client.getState?.().catch?.(() => undefined);
        const said = state?.autoCompactionEnabled;
        if (off.has(id)) {
          // A chat whose pi already has it off needs no write: its off stands, and the
          // file the write would touch belongs to the chats nobody told off.
          if (said === false) continue;
          await client.setAutoCompaction?.(false);
          done++;
        } else if (said === false) {
          // Off with nothing on the books saying it is this chat's: it is the off this
          // chat's pi read out of the file, which is the switch of the chats the portal
          // stopped. Its compaction is what the file owes it, so it is given back on
          // this chat — the write lands in the file too, which the repair below leaves
          // the switch for every chat nobody told off.
          await client.setAutoCompaction?.(true);
          done++;
        }
      } catch {
        // A chat that cannot be put back off is a chat that keeps what its pi has;
        // its record stands, and the next reload answers it.
      }
    }
    // The file is left what it said before this chat's off went into it. A file that
    // already reads on owes nothing, which is the common case: a chat's start, a
    // reload, a save — none of them writes the switch when nobody moved it.
    if (fileSaid && readCompactionSettings().enabled === false) {
      try {
        await writeCompactionSettings({ enabled: true });
      } catch {
        // The file keeps the off; the chats told off are off, and a chat started
        // later takes the off with it. Nothing here is worse than not trying.
      }
    }
    return done;
  }

  /**
   * The switch one chat's stopped compaction left in pi's file, taken back at the start.
   *
   * `setAutoCompaction` on one chat is a write to `compaction.enabled` in pi's own file,
   * and that is the switch for every chat. So the chat whose summary could not be written
   * — told to stop paying minutes for attempts that cannot work — left every chat started
   * after it with no compaction at all: such a chat runs to the wall of its context, the
   * model answers with a token of thinking, and the portal's carry-on line is sent to it,
   * which is the shape the gunner chats ended in. The file reading off is never something
   * the portal asked for as a global state — every chat's off it knows is one chat's — so
   * it is the portal's own hand to take off the file:
   *
   * - each chat it stopped, its own by record or read back from the sentence it was told
   *   (see db's `seedCompactionStopsFromNotices`), keeps its off on its own pi, which is
   *   the only place one chat can be told, and its record is what names the room that
   *   turns its attempts back on;
   * - the file is given the switch back, which is what every chat the portal did not tell
   *   off, and every chat opened later, is owed;
   * - the chats open now are reloaded, so the switch reaches them where they sit, and each
   *   one told off is put back off by that reload.
   *
   * `explainCompactionStops`, which the caller runs after this, says each stopped chat in
   * its own transcript: left as a silent state of a file nobody has reason to open, the
   * chat reads as broken with no reason attached to it.
   */
  async repairCompactionSwitch(): Promise<{ seeded: string[]; takenBack: boolean }> {
    const seeded = seedCompactionStopsFromNotices();
    // The records are honoured whatever the file says: a chat the portal stopped, a chat
    // whose person switched it off, is put off on its own pi at this start — the chat
    // seeded from an old transcript above included, which no chat start and no run start
    // knows about yet. A file that reads on is not written by this.
    const wasOff = readCompactionSettings().enabled === false;
    await this.honorCompactionOffs({ fileSwitch: true });
    // pi reading its own file is how a chat takes the switch: the chats sitting at the wall
    // of their context right now are idle by then, so this is what reaches them.
    await this.refreshSettings();
    return { seeded, takenBack: wasOff };
  }

  /** A changed context limit reaches the chats that are open, not just the ones started later. */
  applyContextLimits(): void {
    // One chat at a time, like refreshSettings: one that is mid-teardown is not a
    // reason for the others to keep the old window, or for the save to fail after
    // the value has been stored.
    for (const [id, s] of this.live) {
      try {
        s.client.applyContextLimit?.();
      } catch (e) {
        console.error(`[portal] could not apply the context window to ${id}: ${(e as Error).message}`);
      }
    }
  }

  /** How far llama.cpp has got through the prompt. Straight out to the browser. */
  reportPrefill(sessionId: string, prefill: unknown): void {
    this.record(sessionId, "portal_prefill", prefill);
  }

  /**
   * What extensions currently show about themselves in a session: the status
   * lines and text widgets pi's TUI would draw in its footer. Kept here, not
   * only streamed, so a page opened later sees them too.
   */
  private extensionUi = new Map<string, { statuses: Map<string, string>; widgets: Map<string, string[]> }>();

  private noteExtensionUi(sessionId: string, msg: any): void {
    let ui = this.extensionUi.get(sessionId);
    if (!ui) this.extensionUi.set(sessionId, (ui = { statuses: new Map(), widgets: new Map() }));
    if (msg.method === "setStatus" && typeof msg.statusKey === "string") {
      const text = plain(msg.statusText);
      if (text) ui.statuses.set(msg.statusKey, text);
      else ui.statuses.delete(msg.statusKey);
    }
    if (msg.method === "setWidget" && typeof msg.widgetKey === "string") {
      const lines = Array.isArray(msg.widgetContent) ? msg.widgetContent.map(plain) : [];
      if (lines.some(Boolean)) ui.widgets.set(msg.widgetKey, lines);
      else ui.widgets.delete(msg.widgetKey);
    }
  }

  /**
   * Commands sent and not yet answered, per session, with how much each has
   * shown, and the error it threw: pi reports that apart from the answer,
   * which counts a command that threw as handled.
   */
  private commandsInHand = new Map<string, InHand[]>();

  /**
   * Sessions whose agent is in a run, from pi's agent_start to agent_settled.
   * Not the session's status, which a command sent marks running as well.
   */
  private inRun = new Set<string>();

  /**
   * Sessions a compaction caught mid-turn — an agent run was still going when
   * the compaction began, so pi left the turn unfinished. Flagged on
   * compaction_start while inRun, cleared on compaction_end, and handed to
   * compactionResumePending below: only a run pi stops for the compaction (a
   * manual compact of a running conversation) is a turn nothing picks up.
   */
  private compactionInterruptedRun = new Set<string>();

  /**
   * Sessions sitting in the gap between a compaction that caught their turn
   * mid-run and the resume that carries the turn on: the compaction has
   * finished, the aborted turn has `agent_settled`ed and marked the session
   * idle, and the resume's own `agent_start` has not arrived yet. The session
   * is not over — it is still holding the turn — so it must keep holding the
   * room under the single-active setting (handing the room over inside that
   * gap is what let a second session start beside it and two Tasks run at
   * once), and the Task watcher must not settle the attempt on that idle.
   * Handed over from compactionInterruptedRun in the same breath compaction_end
   * clears it, so the room is never momentarily free, and cleared when the run
   * carries on — a turn_start, which is pi continuing the turn itself — or when
   * the person stops the chat, which is the end of the work.
   */
  private compactionResumePending = new Set<string>();

  /**
   * Auto-compactions this chat has failed in a row, since its last success.
   * See noteCompactionFailure.
   */
  private compactionFailures = new Map<string, number>();
  /**
   * The chats already stopped for a compaction that left them where they were asked
   * again (see `keepCompactionRoom`). A stop is one act per chat: it takes the chat's
   * own switch, so there is no second automatic compaction of that chat to be read at
   * again — what can come is one the person started by hand, and its room is theirs, not
   * this chat's to take a second notice for. A stop that was answered by room is not in
   * this set any more: the numbers it stood on are gone, and a chat stopped again on new
   * ones says so again (see `resumeStoppedCompaction`).
   */
  private roomNeverWon = new Set<string>();

  /**
   * The chat a compaction ladder of the portal's is working through, see `giveCompactionRoom`.
   *
   * Its attempts are manual compactions, so they arrive as pi's own compaction events, and
   * counted they are failures: three tries of the portal's would read as three of the
   * chat's and stop it for the portal's own attempt. The ladder watches the outcome of its
   * own calls, and these events are its business alone.
   */
  private compactionLadder = new Set<string>();

  /**
   * A room the portal asked a chat for, whose answer has not been read yet.
   *
   * The set above answers whether a chat is in the ladder's hands, and it is let go in
   * the `finally` of the ask — which is not the moment the ask's answer is read. pi
   * writes the compaction's records before its ask answers, so at the event of an ask
   * the ladder no longer held the chat, the guard that asked whether it did answered
   * no at every one of those, and a refusal of a room the portal asked was heard as
   * the chat's own: said in the chat, and counted among the chat's attempts. Held
   * until its answer's events have been read, an answer of a room the portal asked
   * is none of the chat's count and is not said in the chat (fact 10 of
   * `compaction-ladder.ts`); a refusal of the person's own ask of the chat still is
   * told, since that is a question they put to it. Where the ask never reached a
   * compaction's record — stopped on the way out, or a client with no such call —
   * the ask's own end lets it go, since nothing is coming to read it.
   */
  private roomAskAwaiting = new Set<string>();

  /** Hold a room the portal is asking this chat for, until its answer is read. */
  private awaitRoomAnswered(sessionId: string): void {
    this.roomAskAwaiting.add(sessionId);
  }

  /**
   * Let go a room the portal asked for, at the reading that answers it.
   *
   * Called at a compaction's record, where the claim answers whether that record
   * is the portal's ask or the person's own. It is called at the ask's own end
   * only where the ask never reached a compaction's record — see the two places
   * that ask, and why a refusal of a room is left held there.
   */
  private noteRoomAnswered(sessionId: string): void {
    this.roomAskAwaiting.delete(sessionId);
  }

  /**
   * Which models the portal has said "these numbers cannot work" about.
   *
   * One line per model, not per chat: the numbers are the model's, so the fact is one
   * fact for every chat that opens on it, and forty chats on one model would otherwise
   * say it forty times. A chat whose pi cannot name its model is only its own, and is
   * keyed by the session.
   */
  private compactionRoomSaid = new Set<string>();

  /**
   * How full a chat's context was when the portal last said "at the wall" in it.
   *
   * Said on the crossing, and again if it climbs further: a chat that settles at 91%
   * of its window every run for a day is one line, not forty, and a chat that goes on
   * to 96% has a new fact. Reset when it drops back under the wall, so the next time
   * it climbs there is a crossing again.
   */
  private contextWallSaid = new Map<string, number>();

  /** What each chat was last told it left out of its opening prompt, keyed by the chat. */
  private contextCapsSaid = new Map<string, string>();

  /**
   * The line saying a context file was read to its cap rather than whole into the chat.
   *
   * Nothing else says it: the chat simply starts shorter, which reads as nothing
   * having happened, while a project's knowledge base sits outside its prompt. The
   * notice is the person's half of it; the chat's own half is the note left inside the
   * file, naming the sections it did not get (see `context-budget.ts`).
   *
   * Once per chat, and again only where what was left out is different: a restart
   * that cut the same file says nothing new, and a chat whose file grew past the cap
   * — or whose cap was lowered — says the new state.
   */
  private sayContextCaps(sessionId: string, client: PiClient): void {
    const left = client.contextCaps?.() ?? [];
    if (!left.length) {
      this.contextCapsSaid.delete(sessionId);
      return;
    }
    const said = cappedNotice(left);
    if (this.contextCapsSaid.get(sessionId) === said) return;
    this.contextCapsSaid.set(sessionId, said);
    this.record(sessionId, "portal_notice", { text: said, warning: true });
  }

  /**
   * The stopReason the last assistant message pi wrote into a session ended on.
   * `"length"` is the model running out of output tokens in mid-answer: pi ends
   * the run there, but the turn is not over — the answer was cut off mid-sentence
   * (seen last night in BlastRunHero, where the model rambled to its 16,384-token
   * limit listing class names). Read at agent_settled to spot that end.
   */
  private lastStopReason = new Map<string, string>();

  /**
   * What the last assistant message of a run wrote: its token count, and whether any of
   * it was an answer (text or a tool call) rather than only the model's thinking. Read
   * together with `lastStopReason` at `agent_settled`: a run that stopped on `length`
   * having written nothing the person can see is the model stopping inside its own
   * reasoning, with the chat's context already full — the sentence carried on from that
   * is written the same way, and again, which is how a chat came to show the same
   * carry-on line four times in half a minute (measured in chat aCSvv1KGQ9yf, where each
   * of the four answers was a single token of thinking).
   */
  private cutOffAnswer = new Map<string, CutOffAnswer>();

  /**
   * The chat's model's own output limit — what one answer gets, in tokens. pi's models
   * carry it (16,384 for a model that says nothing else), and a chat's answer is measured
   * against it: a run that stopped on `length` having used all of it was cut off in
   * mid-answer, and one that stopped having used a few hundred of it stopped because the
   * context left it no room. Read at the run's start; 0/absent when the executor cannot
   * say, where the answer's own shape is the test instead.
   */
  private modelOutputLimit = new Map<string, number>();

  /**
   * How many times a session's run has been carried on with a turn left in hand,
   * in a row — after the model was cut off at its output limit, or after a turn
   * that ended having written nothing. Bounded: a model that keeps rambling to
   * its output limit, or keeps ending on its thinking alone, must not keep the
   * room open forever, so after this many carries the run is left to end like any
   * other. Cleared when a run ends on its own terms.
   */
  private cutOffCarries = new Map<string, number>();

  /**
   * Sessions sitting in the gap between a run that ended mid-work and the carry-on
   * prompt that resumes it in the same session: the model cut off at its output
   * limit, or a turn that ended with only its thinking, no answer and no work
   * asked for. The same shape as the compaction gap just above: the session reads
   * idle, but the turn is unfinished, so it must keep holding the room (handing
   * the room over inside that gap is what let a second session start beside it
   * and two Tasks run at once) and the Task watcher must not settle the attempt
   * on that idle. Cleared when the carried-on run starts, or when the carry-on
   * will not come at all.
   */
  private cutOffResumePending = new Set<string>();

  /** The extensions whose failure has been said since the last run began, per session. */
  private failuresSaid = new Map<string, Set<string>>();

  private startCommand(sessionId: string, message: string): InHand {
    const text = message.trim();
    const row = this.record(sessionId, "portal_command", { text });
    const command: InHand = { seq: row?.seq ?? -1, name: commandName(text) ?? text, said: 0, inRun: this.inRun.has(sessionId) };
    this.commandsInHand.set(sessionId, [...(this.commandsInHand.get(sessionId) ?? []), command]);
    return command;
  }

  /**
   * How a command ended: run by an extension, a run started or queued, or
   * failed. `quiet` when it showed nothing at all — no line, no dialog, no
   * run — so the chat can say it ran and had nothing to say.
   */
  private endCommand(sessionId: string, command: InHand, end: { outcome?: string; said?: boolean; error?: string }) {
    const inHand = this.commandsInHand.get(sessionId) ?? [];
    // Ended already, when pi went away before it answered.
    if (!inHand.includes(command)) return;
    const list = inHand.filter((c) => c !== command);
    if (list.length) this.commandsInHand.set(sessionId, list);
    else this.commandsInHand.delete(sessionId);
    const error = end.error ?? command.error;
    this.record(sessionId, "portal_command_end", {
      of: command.seq,
      ...(error ? { error } : { outcome: end.outcome ?? "handled" }),
      ...(!error && !end.said && command.said === 0 && end.outcome === "handled" ? { quiet: true } : {}),
    });
  }

  /**
   * pi went before answering the commands it had: they end as failed, rather
   * than running for good and lending their names to notices of later ones.
   */
  private dropCommands(sessionId: string) {
    for (const command of this.commandsInHand.get(sessionId) ?? []) {
      this.record(sessionId, "portal_command_end", { of: command.seq, error: "pi stopped before it answered" });
    }
    this.commandsInHand.delete(sessionId);
  }

  /**
   * Tool calls running in each chat, its subagents' included, by call id. A
   * process pi started for one and one an extension started look the same
   * from outside; only while a call is running can a process be one.
   */
  private calls = new Map<string, Set<string>>();

  /**
   * When each chat's tool calls ran, in `Date.now()`'s time, for telling which of
   * the jobs in a folder a chat started: see startedBy. The calls still going are
   * `open`, by call id. Dropped with its pi.
   */
  private callWindows = new Map<string, { all: { from: number; to?: number }[]; open: Map<string, { from: number; to?: number }> }>();

  private noteCall(sessionId: string, msg: any): void {
    const sub = msg.type === "portal_subagent" && msg.op === "event" ? msg.event ?? {} : undefined;
    const event = sub ?? msg;
    // By call, a subagent's under its own name: one ended mid-call takes its calls with it.
    if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      const call = `${sub ? `${msg.id}:` : ""}${String(event.toolCallId ?? "")}`;
      const subagent = sub ? String(msg.id) : undefined;
      if (event.type === "tool_execution_start") toolCallStarted(sessionId, call, event.toolName, subagent, event.args);
      else toolCallEnded(sessionId, call, event.toolName, Boolean(event.isError), subagent);
    }
    if (msg.type === "portal_subagent" && msg.op === "end") {
      toolCallsCutOff(sessionId, `${msg.id}:`);
    }
    const id = `${sub ? `${msg.id}:` : ""}${String(event.toolCallId ?? "")}`;
    let calls = this.calls.get(sessionId);
    if (event.type === "tool_execution_start") {
      if (!calls) this.calls.set(sessionId, (calls = new Set()));
      calls.add(id);
      if (BACKGROUND_SUPPORTED) this.openWindow(sessionId, id);
    }
    if (event.type === "tool_execution_end") {
      calls?.delete(id);
      this.closeWindows(sessionId, (open) => open === id);
    }
    // A subagent that ended took whatever it was running with it.
    if (msg.type === "portal_subagent" && msg.op === "end") {
      for (const c of [...(calls ?? [])]) if (c.startsWith(`${msg.id}:`)) calls!.delete(c);
      this.closeWindows(sessionId, (open) => open.startsWith(`${msg.id}:`));
    }
    if (calls && !calls.size) this.calls.delete(sessionId);
  }

  private openWindow(sessionId: string, id: string): void {
    let windows = this.callWindows.get(sessionId);
    if (!windows) this.callWindows.set(sessionId, (windows = { all: [], open: new Map() }));
    const window = { from: Date.now() };
    windows.all.push(window);
    windows.open.set(id, window);
    // Dropped a few hundred at a time, not one by one.
    if (windows.all.length > CALL_WINDOWS_KEPT + 500) windows.all.splice(0, 500);
  }

  private closeWindows(sessionId: string, ended: (id: string) => boolean): void {
    const windows = this.callWindows.get(sessionId);
    const now = Date.now();
    for (const [id, window] of windows?.open ?? []) {
      if (!ended(id)) continue;
      window.to = now;
      windows!.open.delete(id);
    }
  }

  /**
   * Whether this chat's own tool call was running when the job began, which is
   * what a job of the chat looks like from here: whatever the agent or an
   * extension started for a call. Another chat in the same folder shows the same
   * jobs, and is not held up by them. A little either side, for the two clocks
   * that are compared, and for an event that came a moment after its call began.
   */
  private startedBy(sessionId: string, job: BackgroundJob): boolean {
    const at = startedWhen(job);
    return (this.callWindows.get(sessionId)?.all ?? []).some((w) => at >= w.from - JOB_CLOCK_SLACK_MS && at <= (w.to ?? Infinity) + JOB_CLOCK_SLACK_MS);
  }

  /** The model a running chat is on now; undefined when it is not running here. */
  async currentModel(sessionId: string): Promise<{ provider: string; id: string } | undefined> {
    const client = this.live.get(sessionId)?.client;
    if (!client) return undefined;
    const { model } = await client.getState();
    return model?.provider && model.id ? { provider: model.provider, id: model.id } : undefined;
  }

  /** Whether a tool call is running in the chat: see calls. */
  callsRunning(sessionId: string): boolean {
    return this.calls.has(sessionId);
  }

  /** Extension status lines and widgets for a session, as they are now. */
  extensionState(sessionId: string): { statuses: { key: string; text: string }[]; widgets: { key: string; lines: string[] }[] } {
    const ui = this.extensionUi.get(sessionId);
    return {
      statuses: ui ? [...ui.statuses].map(([key, text]) => ({ key, text })) : [],
      widgets: ui ? [...ui.widgets].map(([key, lines]) => ({ key, lines })) : [],
    };
  }

  /**
   * A message for, or a stop to, a subagent an extension announced. False
   * when the session is not running here or its executor cannot reach the
   * extensions — the container one cannot.
   */
  subagentInput(sessionId: string, id: string, text: string): boolean {
    return this.live.get(sessionId)?.client.subagentInput?.(id, text) ?? false;
  }

  subagentStop(sessionId: string, id: string): boolean {
    return this.live.get(sessionId)?.client.subagentStop?.(id) ?? false;
  }

  /**
   * What a page says to an extension's own half in a chat, starting the chat's
   * pi if it is not running: a panel opened on a chat left alone for a while
   * still reaches its extension. False where the executor cannot reach the
   * extensions.
   */
  async tellExtension(sessionId: string, extension: string, data: unknown): Promise<boolean> {
    // Asked before pi is started: where it runs in a container there is nobody to tell, and a container
    // started only to find that out would be left running.
    if (EXECUTOR_KIND !== "host") return false;
    const client = await this.ensureClient(sessionId);
    return client.tellExtension?.(extension, data) ?? false;
  }

  /** How a running chat's model is offered a tool now (see PiClient.offers); nothing for a chat whose pi is not running. */
  toolOffered(sessionId: string, tool: string): "direct" | "lazy" | undefined {
    return this.live.get(sessionId)?.client.offers?.(tool);
  }

  /** The session's model is being loaded, or has finished loading. */
  reportModelLoad(sessionId: string, load: unknown): void {
    this.record(sessionId, "portal_model", load);
  }

  /** What llama.cpp measured for the answer it just finished: kept on that answer's message_end. */
  reportTimings(sessionId: string, timings: Timings): void {
    this.stream.timings(sessionId, timings);
  }

  /**
   * Start pi for a session, once.
   *
   * Two callers arriving on a cold session both used to get past the check
   * below and both launch. The later `live.set()` then dropped the first on
   * the floor: a pi session still running, still subscribed to its own events,
   * with an executor nobody would ever clean up — and a Stop that reached
   * whichever one happened to be in the map.
   *
   * askNow() makes it easy to hit, because it starts a client of its own
   * before it prompts, and any two requests landing together on a session
   * nobody has opened yet will do it.
   */
  private async ensureClient(sessionId: string, insideEdit = false): Promise<PiClient> {
    this.refuseIfDiscarded(sessionId);
    this.touch(sessionId);
    // A client started now would read the file the edit is about to rewrite, and
    // go on holding the conversation as it was.
    if (!insideEdit) await this.whenEditable(sessionId);
    const existing = this.live.get(sessionId);
    if (existing?.client.running) return existing.client;

    const starting = this.starting.get(sessionId);
    if (starting) return starting;

    // Cleared whether it worked or not, so a failed start does not leave the
    // session unable to try again.
    const launch = this.startClient(sessionId).finally(() => this.starting.delete(sessionId));
    this.starting.set(sessionId, launch);
    return launch;
  }

  private async startClient(sessionId: string): Promise<PiClient> {
    // What the installed extensions' server halves add to a chat's pi is added as it loads: they are started first.
    await serversSettled();
    // The pi that was let go still has its extensions winding down, on the same
    // conversation file: the next one starts after them.
    await this.releasing.get(sessionId);
    // A delete began while this waited, or while it was held at the edit.
    this.refuseIfDiscarded(sessionId);
    const session = getSession(sessionId);
    if (!session) throw new Error(`Unknown session ${sessionId}`);

    // A session can outlive its folder: a routine's past runs stay, the record
    // of what it did, when the project they ran in is deleted. Said plainly,
    // rather than as whatever starting pi in no directory comes to.
    // An agent's home is made again if need be; a project is not.
    if (agentAt(session.workspace)) agentHome(session.workspace);
    if (!existsSync(session.workspace)) {
      throw new Error(`The folder this chat worked in, ${session.workspace}, is gone. Its history can still be read, but it cannot go on.`);
    }
    const executor = buildExecutor(EXECUTOR_KIND, SESSION_ROOT, briefRoot());
    mkdirSync(path.join(SESSION_ROOT, sessionId), { recursive: true });

    // The session's own choices win over the portal defaults. Without this a
    // restart relaunched pi on the default model, quietly undoing the pick.
    const settings = getSettings();
    const chosen = chatModel(session, settings);
    const client = await executor.launch({
      sessionId,
      workspacePath: session.workspace,
      provider: chosen.provider,
      model: chosen.model || undefined,
      thinkingLevel: session.thinking_level || settings.thinkingLevel || undefined,
      sessionFile: session.pi_session_file || undefined,
      // Not in a chat nobody attends, for the reason a routine run has none: a routine that can make routines, unwatched, can build a chain.
      routineTools: hasRoutineTools(session) && !session.unattended,
      questions: canAsk(session),
      dialogs: hasDialogs(session),
      // A routine run gets the report tool instead: it is the one kind of
      // session with nobody on the other end to read what it found.
      routineSlug: session.kind === "routine" ? session.routine_slug : undefined,
      // A routine may be exempted from taint rules, read per call as the allowlist is; nothing else can be.
      exemptNow: () => (session.kind === "routine" ? routineExemptions(session.routine_slug) : new Set<string>()),
      // Re-read per call: a list that has to wait for a restart to hold is a setting that looks broken.
      allowlistNow: browserAllowlist,
      // The session's settled role picks the context files; the live one gates
      // each tool call, so a group conversation follows whoever is speaking.
      role: session.role,
      ...this.toolsFor(sessionId),
      codemode: modeOf(session.mode)?.codemode ? "only" : undefined,
      // The instructions of a mode the person made, read each time pi builds the prompt (as it starts, reloads or is
      // told its tools): an edit reaches the chats in the mode with the push that follows it (applyToolDefaults), and
      // a mode that was deleted says nothing.
      modeLines: () => {
        const mode = modeOf(getSession(sessionId)?.mode);
        return mode?.instructions ? [mode.instructions] : [];
      },
      // The standing instructions of an autonomous Task are kept in a file the attempt can
      // read, outside the conversation, because a compaction rewrites the conversation and a
      // Task that loses the Completion Requirement with it finishes without the marker and is
      // begun again from nothing (task-brief.ts). Asked as the prompt is loaded, like the mode's
      // lines are: the brief is written as an attempt starts and taken away when it ends, and a
      // chat that has none is told nothing about one.
      briefLines: () => briefLines(sessionId, session.executor),
      // A chat that names no model is reopened on the model of its last answer,
      // and after a spoken turn on the voice model that would be the voice's.
      rememberChatModel: (provider, model) => keepChatModel(sessionId, provider, model),
      canReloadNow: () => this.canReloadNow(sessionId),
      // A heartbeat is the agent looking around on its own: its own context,
      // but held to reading by a role of its own. See heartbeat.ts.
      ...(session.kind === "heartbeat"
        ? { heartbeatAgent: agentAt(session.workspace)?.id, whoNow: () => ({ role: HEARTBEAT_ROLE }) }
        : { whoNow: () => ({ role: this.speakerRole(sessionId), key: this.speakerKey(sessionId) }) }),
    });

    // pi writes the file lazily, so it usually does not exist yet at launch.
    // Recorded the first time it appears, and again whenever pi works from
    // another: from then on this exact conversation is what gets reopened. One
    // that went missing was left recorded, and every launch after it began a
    // new conversation all the same.
    let recordedFile = session.pi_session_file;
    const rememberSessionFile = () => {
      const file = client.sessionFile;
      if (!file || file === recordedFile) return;
      // A file pi has not written yet, in place of one that was recorded: it
      // did not find the conversation, and this chat starts over for the agent.
      // Said once it has something to forget — an answer; a chat whose first
      // message failed never had a file to lose.
      if (recordedFile && !existsSync(file) && hasAnswer(sessionId)) {
        this.record(sessionId, "portal_notice", {
          text: "The saved conversation of this chat could not be found, so the agent starts without it. The messages stay here, but it does not remember them.",
          warning: true,
        });
      }
      recordedFile = file;
      updateSession(sessionId, { pi_session_file: file });
    };
    rememberSessionFile();

    // What this chat's opening prompt left out of a context file, and the room that
    // came from it: said here, in the chat, because this is the moment the file was
    // read to its cap (see context-budget.ts).
    this.sayContextCaps(sessionId, client);

    // A chat reopened after it was told to keep its compaction off — by its person, or
    // by the portal's stop — keeps that. pi's switch is one switch in its own file, and
    // a reopened chat reads it, and the file is left the switch for every chat nobody
    // told off: the record is the only place this chat's own off is kept, and this pi
    // is not in `live` yet, so it is handed along. A chat that reads an off belonging to
    // no record of its own takes its compaction back: the portal's start, its saving of
    // a chat's settings and its timer answer that. A chat opening in the middle of its
    // own run is not the place to ask its pi what it is running: that asks between the
    // run's own steps, and a chat opened while its run is in flight waits on the answer.
    void this.honorCompactionOffs({ ids: [sessionId], clients: new Map([[sessionId, client]]) });

    // A chat of a model nobody has tuned starts on the compaction its model's size asks
    // for, not on pi's defaults for every model: the numbers decide where pi compacts,
    // and pi's defaults (16,384 free of a 131,072 window) put that at 87% of the window,
    // with a head no single answer of this model can write up. Said once per model, in
    // the chat that opened first on it. See applyCompactionPlan.
    //
    // What cannot work at all is said after the sizing, not before it: when the portal
    // owns the numbers it fixes them, and the fix says its own line; a chat left on
    // numbers it cannot work on is the case that has no other line.
    void this.applyCompactionPlan(sessionId, client)
      .catch(() => null)
      .then(() => this.warnCompactionRoom(sessionId, client))
      .catch(() => {});

    // What this session registered, written down as soon as it exists. The
    // settings page offers a default per tool, and needing to open a chat
    // before you can say "off everywhere" would be the wrong way round.
    void client
      .getTools?.()
      .then((tools) => {
        // A lazy tool that this chat was started with, because nobody had seen it before, is taken out of its list again.
        if (rememberTools(tools.map(remembered)).length) return this.applyToolDefaults();
      })
      .catch(() => {
        // A session that cannot list its tools still works; the catalogue
        // simply stays as it was.
      });

    // A new pi process knows nothing of what the last one was retrying.
    this.modelErrors.forget(sessionId);
    client.on("event", (event) => {
      // A client stopped for an edit or a restart can still have a settle in
      // hand; it speaks for a conversation that is no longer this one.
      if (this.stopping.has(client)) return;
      // The end of a call that gave files says what they are, for everything that hears of it: see output-files.ts.
      const msg = withFiles(event, session.workspace);
      // The installed extensions' server halves hear all of it, as it is said.
      chatEvent(sessionId, msg);
      rememberSessionFile();
      // A run the portal started failed after pi had accepted it. Said here,
      // before its agent_settled, so an ask() waiting on it fails instead of
      // answering with what was said so far — and the session stays in error
      // rather than going idle when the settle follows.
      if (msg.type === "portal_failed") {
        const failure = String(msg.error ?? "The run failed");
        this.failed.add(sessionId);
        updateSession(sessionId, { status: "error", last_error: failure });
        this.record(sessionId, "portal_status", { status: "error", error: failure });
        return;
      }
      if (msg.type === "agent_start") this.failed.delete(sessionId);
      this.noteCall(sessionId, msg);
      if (msg.type === "queue_update") {
        const lane = (texts: unknown) => (Array.isArray(texts) ? texts.map(String) : []);
        const queue = { steering: lane(msg.steering), followUp: lane(msg.followUp) };
        if (queue.steering.length || queue.followUp.length) this.piQueue.set(sessionId, queue);
        else this.piQueue.delete(sessionId);
      }
      // A model failure reaches no other place in the stream. Noted before the
      // event that settles it, so an ask() finishing on agent_settled has it.
      const modelFailure = this.modelErrors.take(sessionId, msg);
      if (modelFailure) this.record(sessionId, "portal_notice", { text: modelFailure, error: true });
      if (msg.type === "extension_ui_request") this.noteExtensionUi(sessionId, msg);
      // The agent's questions are kept with the chat until they end, rather than live as the dialogs are.
      if (msg.type === "extension_ui_request" && msg.method === "questions") {
        this.record(sessionId, CHAT_QUESTION, {
          id: msg.id,
          ...(msg.title ? { title: msg.title } : {}),
          questions: msg.questions,
          ...(typeof msg.until === "number" ? { until: msg.until } : {}),
        });
      } else if (msg.type === "extension_ui_cancel" && typeof msg.id === "string" && openChatQuestion(sessionId, msg.id)) {
        // A restart stops the run that waits, so that its tool returns, but the question stays open: the portal
        // that starts next draws it again, and its answers go to the agent as a message (see respondUi).
        const outcome = msg.reason === "expired" ? "expired" : "stopped";
        if (!(this.closing && outcome === "stopped")) this.endQuestion(sessionId, msg.id, outcome);
      } else this.record(sessionId, msg.type, forTranscript(msg));
      // Anything a command in hand shows for itself: see endCommand. Only what
      // a person sees in the chat — a line, a dialog, a run, a message — and
      // not a status or widget, which any extension updates on its own clock.
      // A run is one only for a command sent while none was going: into one,
      // the next start is its queued follow-up's.
      if (
        (msg.type === "extension_ui_request" && SHOWN.has(msg.method)) ||
        (msg.type === "message_end" && msg.message?.role === "custom" && msg.message.display)
      ) {
        for (const c of this.commandsInHand.get(sessionId) ?? []) c.said++;
      }
      if (msg.type === "agent_start") {
        for (const c of this.commandsInHand.get(sessionId) ?? []) if (!c.inRun) c.said++;
      }
      // An extension that failed — its command, or a handler of its — says so
      // in the chat. pi's TUI prints it; here it went nowhere. A command that
      // threw is answered as handled, and this is where it says otherwise: the
      // error goes on its line. The notice is kept, marked as that command's,
      // for whoever asked through a channel, whose answer it is.
      if (msg.type === "extension_error") {
        const threw = /^command:(.+)$/.exec(String(msg.extensionPath ?? ""))?.[1];
        const command = threw ? this.commandsInHand.get(sessionId)?.find((c) => c.name === threw && !c.error) : undefined;
        if (command) command.error = String(msg.error ?? "it threw");
        // A handler that throws on every event says so once a run, not on
        // every tool call: once per extension, whatever each error says — one
        // that names an offset, or a count, differs every time. A command's
        // own is always its own.
        const text = extensionFailure(msg.extensionPath, msg.error);
        const who = String(msg.extensionPath ?? "");
        const said = this.failuresSaid.get(sessionId) ?? new Set<string>();
        if (command || !said.has(who)) {
          if (!command) this.failuresSaid.set(sessionId, said.add(who));
          this.record(sessionId, "portal_notice", {
            text,
            error: true,
            from: "extension",
            // The reason, for a server that dies before the command's end is written.
            ...(command ? { of: command.seq, reason: command.error } : {}),
          });
        }
      }
      // A view drawn for pi's terminal: nothing in a browser can draw it.
      // Said, rather than the command seeming to do nothing.
      if (msg.type === "extension_ui_request" && msg.method === "custom") {
        // Named only when it can only be the command's: during a run, a tool
        // can open one too.
        const inHand = this.commandsInHand.get(sessionId) ?? [];
        const owner = inHand.length === 1 && !this.inRun.has(sessionId) ? inHand[0] : undefined;
        this.record(sessionId, "portal_notice", {
          text: `${owner ? `/${owner.name} opens` : "An extension opened"} a view made for pi's terminal, which the browser cannot show.`,
          warning: true,
          from: "extension",
          ...(owner ? { command: owner.seq } : {}),
        });
      }
      // What an extension says with notify — the answer to a command like
      // /bg-update, or news from a job — is a line pi's TUI prints and then
      // forgets. Here the request is live-only, so without this nothing showed
      // and the command seemed to do nothing. Kept in the chat like the
      // output of a builtin.
      if (msg.type === "extension_ui_request" && msg.method === "notify") {
        const text = plain(msg.message);
        // The answer of the one command in hand, as far as can be told: pi
        // does not say which extension spoke. A channel hears only its own.
        const inHand = this.commandsInHand.get(sessionId) ?? [];
        if (text) {
          this.record(sessionId, "portal_notice", {
            text,
            ...(msg.notifyType === "error" ? { error: true } : msg.notifyType === "warning" ? { warning: true } : {}),
            from: "extension",
            ...(inHand.length === 1 ? { command: inHand[0].seq } : {}),
          });
        }
      }
      // Status follows pi's own run state rather than being guessed at the
      // moments the portal happens to know about. agent_start covers a run
      // nobody here asked for — a queued follow-up picked up on its own, a
      // routine, a message that arrived through a channel.
      if (msg.type === "agent_start") {
        this.runsStarted.set(sessionId, (this.runsStarted.get(sessionId) ?? 0) + 1);
        // We claimed the room before pi started; from here on the run itself
        // (`inRun`) is what holds it, so drop the claim — keeping it would make
        // this session stay "active" forever under the single-active setting,
        // and the queue would never drain again.
        this.singleActiveClaiming.delete(sessionId);
        this.inRun.add(sessionId);
        // A resume after a mid-turn compaction, or the carry-on after a run the
        // model cut itself off on, has landed: this run is the turn carrying on,
        // so the gap it was holding the room through is over and the run itself
        // holds it from here.
        this.clearResumePending(sessionId);
        // A fresh run: forget how the last one ended. The carry-on budget is
        // kept, not reset here — the resume that carries a cut-off turn on is
        // itself a run, and resetting it there would never count the carries.
        this.lastStopReason.delete(sessionId);
        this.cutOffAnswer.delete(sessionId);
        this.failuresSaid.delete(sessionId);
        // What one answer gets in this chat's model, for the cut-off test at the run's
        // end: read while the run is going, so the settle that needs it has it.
        void this.noteOutputLimit(sessionId, client);
        this.mark(sessionId, "running");
      }
      if (msg.type === "message_start" && msg.message?.role === "user") this.takeIn(sessionId, msg.message.content);
      // What a run ended on is read back at agent_settled: only an assistant
      // message says it, and the last one says how the model stopped.
      if (msg.type === "message_end" && msg.message?.role === "assistant") {
        const reason = msg.message.stopReason;
        if (typeof reason === "string") this.lastStopReason.set(sessionId, reason);
        this.cutOffAnswer.set(sessionId, answerShape(msg.message));
      }
      // agent_settled, not agent_end: agent_end fires once per agent run, and
      // a run is followed by retries, auto-compaction and any queued message,
      // all of it still the model working. Settling on agent_end is what made
      // the Stop button disappear halfway through.
      if (msg.type === "agent_settled") {
        // Two ends of a run leave work in hand that nothing resumes by itself.
        // The model ran out of output tokens in mid-answer: pi ends the run, but
        // the turn is not over — the answer was cut off. Or the model concluded the
        // turn having written nothing anyone can read: only its thinking, no answer,
        // and no work asked for. Carrying either on in the same session is what keeps
        // the work: left as it is, this idle reads as a finished run, the Task watcher
        // settles the attempt as failed, and the queue loop launches a brand-new
        // session that starts the Task again from nothing — which is how BlastRunHero's
        // `E2` Task (16717a00, 12 November) lost its first attempt: the chat compacted
        // at 20:01:26, pi wrote the turn's next answer as thinking alone (26 tokens,
        // `stopReason: stop`, "Both are already done — the summary cut off mid-work"),
        // nothing was carried on, and a fresh session at 20:02:15 began the Task over.
        // Held before the idle is published below, so neither the watcher nor the queue
        // sees the room as free in the gap.
        const carries = this.cutOffCarries.get(sessionId) ?? 0;
        const shape = this.cutOffAnswer.get(sessionId);
        const reason = this.lastStopReason.get(sessionId);
        const cutOff = reason === "length" ? shape : undefined;
        // The other end: the model stopped of its own accord (not out of its output,
        // not an error, not a Stop) with nothing in the answer to carry on from. The
        // `length` shape of writing nothing is the context having no room left, which
        // the test below answers — a carry-on of that is the same nothing written
        // again, and it is said rather than carried. Here the chat had room and the
        // turn simply ended on its thinking, which is no end of the work.
        const silent = reason === "stop" && shape !== undefined && !shape.wrote;
        // A third shape of the same end: the turn asked for its next piece of work
        // as words — tool-call markup written into the answer, where pi reads only
        // prose — so nothing ran and the run stopped with the work unfinished. BlastRunHero's
        // `Brutes should shoot` Task (c67318ec, 15 November) lost its fourth attempt
        // that way at 06:04:03: 53 tokens of `<tool_call><function=build>` after a
        // `grep` of the whole repo timed out at 60 seconds, `stopReason: stop`, no
        // promise, and a fifth session begun from nothing.
        const askedInText = reason === "stop" && shape?.askedAsText === true;
        // And the fourth: the answer came back errored because nothing was there to
        // write it — the local engine gone, a connection dropped, a provider at its
        // limit. pi has already retried what it recognises three times; what is left
        // at the run's end is a turn with its work unfinished and a provider that may
        // well answer a minute later. Three of that Task's five attempts ended on
        // exactly this (03:23:16, 04:38:58 mid-`write`, 05:16:59 mid-`write`), each
        // settled failed and begun again in a fresh session: 3 hours 18 minutes for a
        // change the fifth attempt described as already sitting in the working tree.
        // An error that says the ask itself cannot be answered — a Stop, a stopped
        // compaction, no model, a quota spent, a context with no room — is not this,
        // and is left as the run's end.
        const errorWait = reason === "error" && shape !== undefined ? carryWaitForModelError(shape.errorMessage) : null;
        const limit = this.modelOutputLimit.get(sessionId) ?? 0;
        let carryingOn = false;
        if (carries < 3 && cutOff && this.answerWasCutOff(cutOff, limit)) {
          carryingOn = true;
          this.cutOffCarries.set(sessionId, carries + 1);
          this.cutOffResumePending.add(sessionId);
          // The idle coming up is not a finished chat: a carry-on is following
          // it, and only the end of that gets announced. Same suppression the
          // compaction resume uses.
          markCompactionResume(sessionId);
          this.scheduleResumeAfterCompaction(sessionId, "Carry on where you left off. Your last answer was cut off at the model's output limit, mid-sentence, not at the end of the work.", "cut-off");
        } else if (silent && carries < 3) {
          carryingOn = true;
          this.cutOffCarries.set(sessionId, carries + 1);
          this.cutOffResumePending.add(sessionId);
          markCompactionResume(sessionId);
          this.scheduleResumeAfterCompaction(sessionId, "Carry on where you left off. Your last turn ended with only its thinking, no answer and no work asked for, which is not the end of the work.", "silent");
        } else if (askedInText && carries < 3) {
          carryingOn = true;
          this.cutOffCarries.set(sessionId, carries + 1);
          this.cutOffResumePending.add(sessionId);
          markCompactionResume(sessionId);
          this.scheduleResumeAfterCompaction(sessionId, "Carry on where you left off. Your last answer wrote the tool call it wanted as text, which asks for nothing — put the call in a call, and carry on where you stopped.", "tool-text");
        } else if (errorWait !== null && carries < 3) {
          carryingOn = true;
          this.cutOffCarries.set(sessionId, carries + 1);
          this.cutOffResumePending.add(sessionId);
          markCompactionResume(sessionId);
          // Held for the wait the failure asks for: a rate limit's own window is
          // seconds, and the engine is restarted by the next request, so the ask is
          // what starts it. The room is held through the wait, so nothing else takes
          // it and no fresh session begins the Task over beside it.
          this.scheduleResumeAfterCompaction(sessionId, "Carry on where you left off. Your last answer failed with a model or engine error, not an end of the work; the work is still in hand. Pick up where you stopped.", "model-error", errorWait);
        } else {
          // A stop that was neither a cut-off answer nor an answer that wrote nothing,
          // or the budget spent: said once, where the person sees the chat end, so the
          // chat's last line is why it stopped and not the carry-on that stopped the
          // same way.
          if (cutOff) this.noteCutOffEnd(sessionId, cutOff, limit, carries);
          else if (silent) this.noteSilentEnd(sessionId, carries);
          else if (askedInText) this.noteToolTextEnd(sessionId, carries);
          else if (errorWait !== null) this.noteModelErrorEnd(sessionId, shape?.errorMessage ?? "", carries);
          // Ended on its own terms, or out of carries: the carry-on budget is spent,
          // so a later run in this session gets a fresh one.
          this.cutOffCarries.delete(sessionId);
        }
        this.inRun.delete(sessionId);
        // A mid-turn compaction whose run ended with pi going quiet — the manual
        // compaction of a running conversation, which pi aborts before compacting
        // — leaves the turn unfinished, and the resume that carries it on starts
        // a run of its own. Decided here, at the run's end, and only here: a run
        // that went on after the compaction dropped the marker at its turn_start
        // and wants no resume beside the work already going.
        // Only one line picks the turn up. The carry-on of a cut-off answer is
        // already that line: both are decided in the same breath, and a second
        // resume landing in the run the first starts is queued into it, where the
        // model reads it as an order to work — the chat answering "resume where you
        // left off" every turn, which is what a person sees as a repeated message.
        if (this.compactionResumePending.has(sessionId)) {
          if (carryingOn) this.compactionResumePending.delete(sessionId);
          else if (client.isIdle?.() !== false) this.scheduleResumeAfterCompaction(sessionId);
        }
        // Any claim this session still held — a message queued into the run
        // going added one — ends with the run; drop it here too, or it would
        // keep the session "active" forever and the queue would never drain.
        this.singleActiveClaiming.delete(sessionId);
        this.settleWaiting(sessionId);
        if (!this.failed.delete(sessionId)) this.mark(sessionId, "idle");
        // The run is over, and this is the moment the portal can see how full the chat's
        // context is: a chat that ends a run at 91% of its window has a compaction behind
        // it that did not land. Said in the chat, and sized there where the numbers are
        // the portal's to size. See handleContextAtWall.
        void this.handleContextAtWall(sessionId, client);
        // A run ends here — no retry, no compaction left to land, no carry-on
        // to follow — so under the single-active setting the room may pass to
        // the next request waiting its turn. The exception is a compaction that
        // caught this session's turn mid-run: its aborted run settles exactly
        // here, and the resume that carries the turn on has not started yet. A
        // run the model ended out of output tokens mid-answer sits in the same
        // gap, waiting for its carry-on. That gap keeps the session active
        // (compactionResumePending / cutOffResumePending), so the hand-over
        // below finds the room still held and starts nothing beside it.
        if (singleActiveSessionEnabled()) void this.processQueue();
        if (client.reloadDue) void this.reloadSettled(sessionId, client);
      }
      // A compaction caught mid-turn — a run was still going when it began —
      // leaves the turn unfinished only when pi stops the run for it, as it does
      // for a manual compaction of a running conversation (compact() aborts
      // first). Auto-compaction at a turn boundary, and the overflow recovery,
      // are followed by pi's own next turn, which carries the work on (see
      // turn_start below). Detect the mid-turn case here; the resume is sent
      // where the run ends, see agent_settled. A compaction of an idle chat (the
      // turn had already concluded) is not this.
      if (msg.type === "compaction_start") {
        if (this.inRun.has(sessionId)) {
          this.compactionInterruptedRun.add(sessionId);
          // The aborted run can read idle for one poll between the compaction
          // and the resume; never announce that as a finished chat.
          markCompactionResume(sessionId);
        }
      }
      if (msg.type === "compaction_end") {
        // Hand the interrupted marker to the resume-pending one in the same
        // breath: the aborted turn's agent_settled can arrive on either side
        // of this, and either way the session must still read as active and
        // mid-compaction, or the queue would hand the room to another session
        // (or settle this one's attempt) in the gap before the resume starts.
        const interrupted = this.compactionInterruptedRun.delete(sessionId);
        // A compaction the person stopped is not a turn left unfinished: the
        // Stop already called the resume off (see abort(), "the Stop is the end
        // of the work, so the resume is called off"), and pi writes this record
        // of it AFTER that — at 12:36:12.904 on 11 November in BlastRunHero the
        // Stop came first and this record came at 12:36:12.907. Read as a turn
        // in hand, the record calls the resume back: a run is started in a chat
        // the person stopped, answers "This operation was aborted" with nothing
        // in it, and the Task's attempt is settled as failed over work still in
        // hand. The same reading `noteCompactionFailure` already keeps: an
        // aborted compaction says nothing about the chat's work.
        const armed = interrupted && msg.willRetry !== true && msg.aborted !== true;
        if (armed) {
          this.compactionResumePending.add(sessionId);
        }
        this.noteCompactionFailure(sessionId, msg);
        // This record ends the marker of a turn pi stopped for a compaction, and
        // where it arms no resume of ours there is no run's end after it to hand
        // the room over: the marker was the last thing keeping the session's room
        // held, so it goes free here. Left alone, the queue waits on a session
        // nobody is coming back to — which is the rest of 12:36 on 11 November in
        // BlastRunHero: six chats left a queue that never started again, the one
        // that did answer nothing at zero tokens and settle the Task's attempt as
        // failed over work still in hand. Same hand-over agent_settled does when
        // a run ends; the guards are its own — a run still going, a resume of
        // ours still to come, or the portal's own compaction still unwinding keep
        // the room read as held, and `processQueue` finds it held.
        if (interrupted && !armed && !this.inRun.has(sessionId) && !this.compactionResumePending.has(sessionId)) {
          if (singleActiveSessionEnabled()) void this.processQueue();
        }
      }
      // A turn starting is the work carrying on: pi's own next turn after a
      // mid-turn compaction, or a queued follow-up drained into the run going.
      // Nothing is left for a resume of ours to pick up, and one landing inside
      // a run that is going is queued into it and read as an order to start
      // working again — which is how a chat ends up answering the same
      // "resume where you left off" over and over, never finishing.
      if (msg.type === "turn_start") {
        this.compactionResumePending.delete(sessionId);
      }
    });

    client.on("stderr", (chunk: string) => {
      const text = chunk.trim();
      if (text) this.record(sessionId, "stderr", { text });
    });

    client.on("exit", ({ code, signal }: { code: number | null; signal: string | null }) => {
      if (this.stopping.has(client)) return;
      if (this.live.get(sessionId)?.client && this.live.get(sessionId)?.client !== client) return;
      this.live.delete(sessionId);
      this.stream.clear(sessionId);
      this.forgetPi(sessionId);
      const current = getSession(sessionId);
      // A clean exit after a finished run is normal; anything else is a failure
      // worth surfacing in the UI rather than leaving as a silent stall.
      if (current?.status === "running") {
        const message = `pi exited unexpectedly (code=${code} signal=${signal})`;
        updateSession(sessionId, { status: "error", last_error: message });
        this.record(sessionId, "portal_status", { status: "error", error: message });
      }
      // A crashed run is over whether or not it said so, so under the
      // single-active setting the room it left may pass to the next waiter.
      if (singleActiveSessionEnabled()) void this.processQueue();
      executor.cleanup?.(sessionId).catch(() => {});
    });

    // One copy, here: what an extension puts in the box outlives the pi that
    // put it there, and a send from the box finds it.
    client.useDrafts?.({ get: () => this.drafts.get(sessionId), set: (text, caret) => this.setDraft(sessionId, text, caret) });
    this.live.set(sessionId, { client, executor });
    chatLife("started", sessionId);
    this.touch(sessionId);

    return client;
  }

  /**
   * Compaction in flight, per session. A cancelled one is still running until
   * pi has unwound it, and both Stop and the next prompt have to wait.
   */
  private compacting = new Map<string, Promise<void>>();

  /** Runs pi has started, per session: whether one began while something else was going. */
  private runsStarted = new Map<string, number>();

  /** A Stop that arrived before there was anything to stop. */
  private cancelPending = new Set<string>();

  /**
   * Stops pressed with no pi to abort, counted per session. A message that was
   * waiting for pi to start when one came is not sent: see submit().
   */
  private stops = new Map<string, number>();

  /**
   * Every Stop pressed, per session, whether pi was up or not. What is waiting
   * on a run reads it before and after, to tell one that was stopped from one
   * that finished: see ask's onStopped.
   */
  private aborts = new Map<string, number>();

  /** Client startup in flight, so two callers cannot launch two of them. */
  private starting = new Map<string, Promise<PiClient>>();

  /** When each running pi last did anything — said an event, was started, was used — for letting an idle one go. */
  private activity = new Map<string, number>();

  private touch(sessionId: string): void {
    if (this.live.has(sessionId)) this.activity.set(sessionId, Date.now());
  }

  private reaper?: NodeJS.Timeout;
  private tender?: NodeJS.Timeout;

  /**
   * Lets the pi of a chat nobody has used for a while go, every minute.
   *
   * Each is a whole pi, every extension loaded and the conversation in memory,
   * or a container of up to a few gigabytes. Nothing else ever released one:
   * thirty people on a channel held thirty, and a routine run in a clean
   * session each hour left twenty-four a day. The chat is not lost — the next
   * message starts pi again from its file — but only where pi can pick it up
   * again: a container's cannot yet (see `Executor.resumes`), so one that was let
   * go would meet the next message as a stranger, and its chats are kept.
   * Started by the server, so that anything that imports this builds no timer.
   */
  startReaper(everyMs = 60_000): void {
    if (this.reaper) return;
    this.reaper = setInterval(() => void this.reapIdle().catch((e) => console.error(`[portal] could not stop idle sessions: ${(e as Error).message}`)), everyMs);
    this.reaper.unref();
  }

  /**
   * The shared compaction switch, kept the file's: one chat's stop is one chat's off,
   * and the chats that read that off when they start are not the chat that was stopped.
   *
   * Tended on a timer, not in a chat's hot paths. A state fetch asked of a chat that is
   * mid-run is a request among the run's own — it lands among the answers a command sent
   * into the run is waiting for, and a chat opened while its run is in flight waits on
   * it, which is worse than the leak it repairs. So: at the portal's own start, at the
   * start of a chat nobody switched off, when a chat's settings are saved, and here.
   */
  startSwitchTender(everyMs = 5 * 60_000): void {
    if (this.tender) return;
    this.tender = setInterval(
      () => void this.honorCompactionOffs({ fileSwitch: true })
        .then((repaired) => (repaired ? this.refreshSettings() : undefined))
        .catch((e) => console.error(`[portal] could not tend the compaction switch: ${(e as Error).message}`)),
      everyMs,
    );
    this.tender.unref();
  }

  /** The sessions whose pi it stopped. `now` and `idleMs` are for a test to set. */
  async reapIdle(idleMs = IDLE_STOP_MS, now = Date.now()): Promise<string[]> {
    const stopped: string[] = [];
    for (const [id, { client, executor }] of [...this.live]) {
      if (now - (this.activity.get(id) ?? now) < idleMs || this.inUse(id, client)) continue;
      // A pi that cannot carry on its conversation when it is started again
      // would make the next message a new one: not let go for being idle.
      if (executor.resumes === false) continue;
      // Letting pi go tells its extensions, and one that started a build or a
      // dev server in the background ends it then, with nobody told. Its jobs
      // are not use of the chat as far as pi knows, so they are looked for here.
      const seen = this.activity.get(id);
      if (await this.holdsJobs(id)) continue;
      // The look took a moment: the chat may have been used, or let go, since.
      if (this.live.get(id)?.client !== client || this.activity.get(id) !== seen || this.inUse(id, client)) continue;
      await this.stop(id);
      stopped.push(id);
    }
    return stopped;
  }

  /**
   * Whether something this chat started is still running in its folder, whatever
   * ran it: see background.ts. Not the jobs of the other chats that work there:
   * thirty conversations in an agent's home would be held by one dev server.
   * `fresh`: the folder is looked at now, not as it was up to a second ago, for
   * a chat that has only just made its last call.
   */
  async holdsJobs(sessionId: string, fresh = false): Promise<boolean> {
    const workspace = getSession(sessionId)?.workspace;
    if (!BACKGROUND_SUPPORTED || !workspace) return false;
    const jobs = await listJobs(workspace, false, fresh).catch(() => []);
    return jobs.some((job) => job.state !== "exited" && this.startedBy(sessionId, job));
  }

  /** Whether stopping this chat's pi would take something with it: a run, a command, a dialog, a subagent, an edit. */
  private inUse(sessionId: string, client: PiClient): boolean {
    return (
      !client.running ||
      this.isBusy(sessionId) ||
      this.compacting.has(sessionId) ||
      this.editing.has(sessionId) ||
      this.starting.has(sessionId) ||
      (this.prompting.get(sessionId) ?? 0) > 0 ||
      this.sending.has(sessionId) ||
      this.waiting.has(sessionId) ||
      this.commandsInHand.has(sessionId) ||
      this.calls.has(sessionId) ||
      this.backgroundWork(sessionId) ||
      // An extension's server half asked for this chat's pi to be kept while work of its own goes on.
      extensionHolds(sessionId) ||
      client.isIdle?.() === false ||
      (client.dialogsOpen?.() ?? 0) > 0
    );
  }

  /** Move a session's status and tell whoever is watching, in that order. */
  private mark(sessionId: string, status: "running" | "idle"): void {
    if (getSession(sessionId)?.status === status) return;
    updateSession(sessionId, status === "running" ? { status, last_error: null } : { status });
    this.record(sessionId, "portal_status", { status });
  }

  /**
   * Submit a prompt.
   *
   * The session is marked running before anything else, because starting pi
   * for the first message in a session takes seconds and the composer has
   * nothing to show for them otherwise.
   *
   * False when a Stop got there first and the message was never sent.
   * `stopsBefore` is how many Stops the session had had when the caller began to
   * start pi for it, for one that started it before asking: see askNow.
   */
  async prompt(sessionId: string, message: string, options?: PromptOptions, insideEdit = false, stopsBefore?: number): Promise<boolean> {
    // Before the session is marked as anything: nothing of it is to be written once it is going.
    this.refuseIfDiscarded(sessionId);
    // Under the single-active setting one session holds the room and every
    // other waits its turn. Nothing bypasses this — no kind of run gets a
    // pass — so two things can never both reach the engine. A message for the
    // active session itself still goes in — pi queues it into the run going —
    // so only a different session is held back. An edit keeps its own ordering
    // and is never queued here (it rewrites the conversation pi reads), and a
    // prompt for the session that already holds the room is not held back by
    // it — only by some *other* session, see blockedBy().
    //
    // The check above and the claim below run one after the other with no
    // await between them, so two prompts for two different sessions can never
    // both read the room as free and then each claim it. The check is
    // synchronous; the claim is, too. Only after that do we yield.
    if (
      !insideEdit &&
      singleActiveSessionEnabled() &&
      this.blockedBy(sessionId)
    ) {
      this.singleActiveQueue.push({ sessionId, message, options });
      throw new PromptQueuedForSingleActive();
    }
    // The room is free, and we are about to start a fresh run of our own. Claim
    // it now, synchronously, so no other prompt can slip in beside us before pi
    // starts. The claim passes to `inRun` when pi starts (the agent_start
    // handler), and is dropped here if the run never got far enough to bring pi
    // up — see below — so a failed start never locks the room for good.
    if (!insideEdit && singleActiveSessionEnabled()) this.singleActiveClaiming.add(sessionId);
    // Callers ask first, where there is someone to tell; this is so that one
    // which did not is refused too, before the session is marked as anything.
    const refused = options?.images?.length ? await picturesRefused(message) : undefined;
    if (refused) throw new SessionEditError("unsupported", refused);
    // Behind an edit in progress, not through it: see withEdit.
    if (!insideEdit) await this.whenEditable(sessionId);
    // A reload that came due while something went on that it would have cut off, and that nothing has taken since:
    // before this message starts a run, so the run's first request has the tools as they are now. Not where a run
    // is going or a message is on its way to pi: a step of that run takes it. Read from the status, which says both,
    // not from isBusy(): that counts a message ask() is sending, and so this one where ask() sent it.
    const due = this.live.get(sessionId)?.client;
    if (!insideEdit && due?.reloadDue && getSession(sessionId)?.status !== "running") await this.reloadSettled(sessionId, due);
    this.prompting.set(sessionId, (this.prompting.get(sessionId) ?? 0) + 1);
    // Kept so the block below can tell a line that never went (a Stop got
    // there first, answered as false — see prompt()'s contract) from one that
    // went and failed on its way through: only the first leaves nothing to
    // lift the claim later.
    let sent: boolean | undefined;
    try {
      sent = await this.promptNow(sessionId, message, options, insideEdit, stopsBefore);
      return sent;
    } finally {
      const left = (this.prompting.get(sessionId) ?? 1) - 1;
      if (left) this.prompting.set(sessionId, left);
      else this.prompting.delete(sessionId);
      // If the run did not get as far as starting pi, there is nothing left to
      // lift the claim later, so lift it now: a failed start must not leave the
      // room locked for good. The same is true of a message a Stop got in front
      // of: prompt() says so by answering false, and the line never went, so
      // the claim made for it is let go the same way — leaving it held a room
      // for a line that will not come is what left a queue waiting on a chat
      // the person had stopped (11 November, at 12:36:12.904 beside a
      // compaction stopped there, in BlastRunHero).
      if (sent === false && !insideEdit && singleActiveSessionEnabled() && !this.inRun.has(sessionId)) {
        this.singleActiveClaiming.delete(sessionId);
        // Nothing else is coming for this session's turn, and the mark of a
        // resume that will come is dropped where the resume is refused — see
        // scheduleResumeAfterCompaction — so the room may pass to the next
        // request waiting its turn.
        void this.processQueue();
      }
      if (!insideEdit && singleActiveSessionEnabled() && !this.live.has(sessionId) && !this.inRun.has(sessionId)) {
        this.singleActiveClaiming.delete(sessionId);
      }
    }
  }

  /**
   * Prompts on their way in, per session, past the wait for an edit: an edit
   * whose run failed does not go back over one. See settleEdit.
   */
  private prompting = new Map<string, number>();

  private async promptNow(sessionId: string, message: string, options: PromptOptions | undefined, insideEdit: boolean, stopsBefore?: number): Promise<boolean> {
    this.mark(sessionId, "running");
    // Same reason as in abort(): a session mid-compaction is detached from
    // agent events, and a prompt started there is invisible.
    await this.settleCompaction(sessionId);
    // The compaction published idle on its way out, after this prompt had
    // already claimed the session. Without this the composer loses its Stop
    // and isBusy() reads false for however long pi takes to answer.
    this.mark(sessionId, "running");
    const logged = { images: false, queued: false, command: false, failedOnLine: false };
    // Before the line reaches pi, so a chat that is an autonomous Task's run and
    // was resumed into its own conversation has its brief back where it reads it —
    // the restart took the previous attempt's file with it, and the file is what
    // tells a run the marker it has to finish on — and so the Task is watched from
    // this run onward (task-execution.ts).
    taskRunAdopt(sessionId);
    try {
      const sent = await this.submit(sessionId, message, options, insideEdit, logged, stopsBefore);
      // A Stop got in front of the line: nothing started, so whatever was taken up
      // for it above is given back rather than left as a run that never went.
      if (!sent) taskRunRelease(sessionId);
      return sent;
    } catch (e) {
      const busy = this.live.get(sessionId)?.client.isIdle?.() === false;
      // A command refused: its line in the chat says so, and why. The chat
      // itself did not fail, and saying it did put the same error there twice.
      // Only while pi is still up: one that died has said so, and set the
      // chat in error, before the refusal got here.
      if (logged.failedOnLine) {
        if (!busy && this.live.has(sessionId)) this.mark(sessionId, "idle");
        throw new CommandFailed((e as Error).message);
      }
      // Refused on its way into a run that goes on — a message queued into
      // it, or a command sent beside it: that run is not what failed, and
      // will settle the session itself. Marked failed, the page would take
      // every call still open in it for one that was cut off.
      const failure = plainFailure((e as Error).message);
      if (!((logged.queued || logged.command) && busy)) {
        updateSession(sessionId, { status: "error", last_error: failure });
        this.record(sessionId, "portal_status", { status: "error", error: failure });
      }
      throw failure === (e as Error).message ? e : new Error(failure);
    } finally {
      // Pictures no event names are never shown again, so they are not kept:
      // a message that never got there, or a command that went to pi without a
      // chat line. An edit's are the original message's, which an undo brings back.
      if (!insideEdit && !logged.images && options?.images?.length) dropImages(IMAGE_ROOT, sessionId, options.images);
    }
  }

  private async submit(
    sessionId: string,
    message: string,
    options?: PromptOptions,
    insideEdit = false,
    logged = { images: false, queued: false, command: false, failedOnLine: false },
    stopsBefore = this.stops.get(sessionId) ?? 0,
  ): Promise<boolean> {
    const client = await this.ensureClient(sessionId, insideEdit);
    const images = options?.images ?? [];
    // Stop pressed while pi was still starting for it. There was no run to
    // abort then, so it is honoured here: the message goes back to the person
    // as not sent, where it would otherwise be answered seconds later.
    if ((this.stops.get(sessionId) ?? 0) !== stopsBefore) {
      const prompt = {
        message,
        ...(options?.voice ? { voice: true } : {}),
        ...(images.length ? { images: forLog(images) } : {}),
        queued: true,
        ...(options?.resume ? { resume: options.resume } : {}),
      };
      const row = this.record(sessionId, "portal_prompt", prompt);
      if (row) {
        logged.images = images.length > 0;
        this.record(sessionId, "portal_unsent", { seqs: [row.seq], prompts: { [row.seq]: prompt } });
      }
      updateSession(sessionId, { status: "idle" });
      this.record(sessionId, "portal_status", { status: "idle", aborted: true });
      return false;
    }
    // Sent from the box, which the page empties as it sends: said here too,
    // or a command reading the box would find itself there.
    if (this.drafts.get(sessionId)?.text.trim() === message.trim()) this.setDraft(sessionId, "");

    // A slash command is an instruction to the agent, not something said in the
    // conversation, so it should not appear as a chat message — its dialog or
    // output is the feedback. Matched against the real command list rather than
    // a bare leading slash, so a message that merely starts with a path like
    // "/etc/hosts is wrong" is still shown.
    const isCommand = await this.looksLikeCommand(client, message);
    logged.command = isCommand;

    // Portal builtins never reach the model — they act on the session itself.
    const builtin = /^\/([\w-]+)\s*(.*)$/.exec(message.trim());
    const serverBuiltin = builtin ? await findServerBuiltin(builtin[1]) : undefined;
    // A command runs in the portal's own process, with its full rights, and no
    // tool call is made that the guard could refuse: it is for the primary user
    // alone. Refused as a command that failed, which the chat is not.
    if ((isCommand || serverBuiltin) && this.speakerRole(sessionId) !== "primary") {
      recordAudit({
        kind: "refused",
        reason: "A command is for the primary user alone",
        subject: message.trim().slice(0, 200),
        personKey: this.speakerKey(sessionId),
        sessionId,
      });
      // The line the caller leaves the word to: the page empties the box as it
      // sends, so without one the text would be gone and nothing said why.
      const refusal = "Commands can only be run by the primary user.";
      this.endCommand(sessionId, this.startCommand(sessionId, message), { error: refusal });
      logged.failedOnLine = true;
      throw new Error(refusal);
    }
    // A command is not a chat message, but it is in the chat: a line that
    // says it was sent, and then whether it is running, done, started a run,
    // or failed. Without one a command that answers nothing looked unsent.
    const command = isCommand || serverBuiltin ? this.startCommand(sessionId, message) : undefined;
    if (serverBuiltin) {
      // Not awaited: /compact is a model call and would hold the request open.
      // Same contract as a prompt — accept it, report through the event stream.
      // Whether a run was going is read before it starts: afterwards, pi can
      // still read as busy with the builtin's own work, a compaction unwinding.
      const during = client.isIdle?.() === false;
      const runs = this.runsStarted.get(sessionId) ?? 0;
      void (async () => {
        try {
          const text = await runBuiltin(serverBuiltin.name, builtin![2], client);
          this.record(sessionId, "portal_notice", { text });
          if (command) this.endCommand(sessionId, command, { outcome: "handled", said: true });
        } catch (e) {
          // Marked as the command's, as an extension's failure is: its line says it.
          this.record(sessionId, "portal_notice", { text: (e as Error).message, error: true, ...(command ? { of: command.seq } : {}) });
          if (command) this.endCommand(sessionId, command, { error: (e as Error).message });
        } finally {
          // Sent into a run, or overtaken by one — started, or on its way to
          // pi — it must not end it: the run settles the session itself, and
          // a page told idle would take every call still open for one that
          // was cut off. Sent from idle, nothing else will clear it.
          const overtaken = (this.runsStarted.get(sessionId) ?? 0) !== runs || this.sending.has(sessionId);
          if (!during && !overtaken && !this.compacting.has(sessionId)) this.mark(sessionId, "idle");
        }
      })();
      return true;
    }

    // Into a run that is going, it waits for pi to take it in. So does one
    // behind a message still on its way to pi: pi reads as idle through the
    // whole of that one's preflight — extension handlers, a compaction check —
    // and only then starts the run this one will be queued into.
    const ahead = isCommand ? undefined : this.sending.get(sessionId);
    const queued = !isCommand && (ahead !== undefined || (client.isIdle ? !client.isIdle() : false));
    logged.queued = queued;
    let waiting: Waiting | undefined;
    const prompt = {
      message,
      ...(options?.voice ? { voice: true } : {}),
      ...(images.length ? { images: forLog(images) } : {}),
      ...(queued ? { queued: true } : {}),
      // Taken in after the current step, rather than when the run ends.
      ...(queued && options?.steer ? { steer: true } : {}),
      // The portal's own line carrying an unfinished turn on, not the person's words.
      ...(options?.resume ? { resume: options.resume } : {}),
    };
    const row = isCommand ? undefined : this.record(sessionId, "portal_prompt", prompt);
    if (row) {
      logged.images = images.length > 0;
      options?.onRecorded?.(row.seq, queued);
      if (queued) {
        waiting = { seq: row.seq, message, images: images.length, prompt };
        this.waiting.set(sessionId, [...(this.waiting.get(sessionId) ?? []), waiting]);
      }
    }
    // Starts a run of its own, when it does: its start is not a waiting
    // message's. See fresh.
    let own: { waiting?: Waiting } | undefined;
    const unfresh = () => {
      const starting = this.fresh.get(sessionId);
      if (!own || !starting?.includes(own)) return;
      starting.splice(starting.indexOf(own), 1);
      if (!starting.length) this.fresh.delete(sessionId);
    };
    // One at a time into pi, in the order they were sent, each once the one
    // before has been accepted — by then its run has begun, and pi queues
    // this one into it instead of starting a second run alongside. A command
    // does not wait: it runs beside a run rather than in it.
    let handed!: () => void;
    const mine = new Promise<void>((resolve) => (handed = resolve));
    const tail = ahead ? ahead.then(() => mine) : mine;
    if (!isCommand) this.sending.set(sessionId, tail);
    let taken: PromptTaken | void;
    try {
      // pi sends a model that cannot see pictures a line saying one was left
      // out, and nothing else. The person is told here, where they can pick
      // another model — and before the answer, which is where it explains it.
      if (images.length) {
        const model = await client.getState().catch(() => undefined);
        const input = model?.model.input;
        if (input && !input.includes("image")) {
          this.record(sessionId, "portal_notice", {
            text: `${model!.model.name} cannot see pictures, so ${images.length === 1 ? "the picture was" : "the pictures were"} left out. Pick a model that takes images to send ${images.length === 1 ? "it" : "them"}.`,
            error: true,
          });
        }
      }
      if (ahead) await ahead;
      // Stopped while it was on its way: already marked as not sent, and pi
      // would otherwise start a run with it that nobody asked for.
      if (waiting && !this.waiting.get(sessionId)?.includes(waiting)) return false;
      // Whether it starts a run is read now, with nothing awaited between here
      // and the prompt: a run that began while this one waited its turn would
      // queue it, and its start taken for this one's put a waiting message in
      // the wrong place. Set before the prompt: pi can start the run, and the
      // message, before the prompt comes back.
      if (!isCommand && (client.isIdle ? client.isIdle() : !queued)) {
        own = { waiting };
        this.fresh.set(sessionId, [...(this.fresh.get(sessionId) ?? []), own]);
      }
      const sent = client.prompt(message, {
        voice: options?.voice,
        ...(images.length ? { images: forPi(images) } : {}),
        ...(options?.steer ? { steer: true } : {}),
      });
      if (waiting) waiting.handing = sent.then(() => {}, () => {});
      try {
        taken = await sent;
      } catch (e) {
        if (command) {
          this.endCommand(sessionId, command, { error: (e as Error).message });
          logged.failedOnLine = true;
        }
        unfresh();
        // Refused, so never queued: nothing for pi to take in. Out of the
        // transcript too — its words go back to the box they came from, and
        // left there as well it would wait at the foot of the chat for good.
        if (waiting && this.unwait(sessionId, waiting)) {
          deleteEvent(waiting.seq);
          this.tellRemoved(sessionId, { from: waiting.seq, to: waiting.seq + 1 });
          logged.images = false;
        }
        throw e;
      }
      if (taken && taken.outcome !== "started") unfresh();
      if (taken?.outcome === "queued") {
        const queuedAs = { lane: taken.lane, text: taken.text };
        if (isCommand) {
          this.queuedCommands.set(sessionId, [...(this.queuedCommands.get(sessionId) ?? []), { command: message, queued: queuedAs }]);
        } else if (!waiting && row) {
          // A run began in the moment it was handed over, and pi queued it:
          // it waits for that run to take it in after all, like any other,
          // and is moved to where it does.
          const late = { queued: true, ...(options?.steer ? { steer: true } : {}) };
          waiting = { seq: row.seq, message, images: images.length, prompt: { ...prompt, ...late } };
          this.waiting.set(sessionId, [...(this.waiting.get(sessionId) ?? []), waiting]);
          notePromptQueued(row.seq, late);
        }
        if (waiting) {
          waiting.queuedAs = queuedAs;
          // Kept with the message where pi made something else of it, for a
          // server that dies before pi reads it: see settleOrphanedMessages.
          if (unspoken(taken.text) !== message) notePromptQueued(waiting.seq, { queuedAs: taken.text });
        }
      } else if (taken?.outcome === "handled" && waiting) {
        // An extension took it and no run will: this is where it went in.
        this.placeTaken(sessionId, waiting);
      }
      if (command) this.endCommand(sessionId, command, { outcome: taken ? taken.outcome : "handled" });
      if (waiting) {
        waiting.handing = undefined;
        waiting.inPi = true;
      }
    } finally {
      handed();
      if (this.sending.get(sessionId) === tail) this.sending.delete(sessionId);
    }
    // A slash command completes inside prompt() without ever starting an agent
    // turn, so no agent_settled arrives to clear the status. Settle it here
    // rather than leaving "working" on screen forever. Asking pi rather than
    // assuming: a message sent mid-run is queued and returns from prompt()
    // immediately, with the model still going.
    if (client.isIdle?.()) {
      // Taken without a run — an extension handled it — so no start of its
      // own is coming, and the next one must not be taken for it.
      unfresh();
      this.mark(sessionId, "idle");
    }
    return true;
  }

  /**
   * Take a message back out of the conversation.
   *
   * Out of pi's record as well as the transcript: see session-edit.ts for why
   * the second half is the point. Refused while a run is going — the agent
   * would be answering something that is being removed underneath it.
   */
  async removeMessage(sessionId: string, seq: number, scope: Scope): Promise<void> {
    await this.withEdit(sessionId, async () => {
      // Its own other versions, and those of the messages after it: those went
      // on from a conversation with it in, and would bring it back. Its own,
      // left, would pass to the message after it. Versions kept inside other
      // branches are left: this message was never in those.
      const sent = sentMessages(sessionId);
      const at = sent.findIndex((m) => m.seq === seq);
      const anchors = at < 0 ? [] : [sent[at - 1]?.seq ?? 0, ...sent.slice(at).map((m) => m.seq)];
      // With the cut: forgotten afterwards, a failure left the message gone
      // from the file and the transcript without the page being told.
      const { removed } = await this.cut(sessionId, seq, scope, { within: () => dropVersionsAt(sessionId, anchors) });
      this.tellRemoved(sessionId, removed);
      this.tellVersions(sessionId);
    });
  }

  /** Edits waiting to finish, by session. */
  private editing = new Map<string, Promise<void>>();

  /**
   * One edit at a time on a conversation, and nothing else starting pi on it.
   *
   * An edit rewrites the file pi reads and drops events; a prompt arriving in
   * the middle would open a client on the old conversation, or have its own
   * event deleted with the tail. Held from before the busy check to after the
   * replacement is sent or the old conversation is back. Other callers wait for
   * it rather than fail — a message from a channel arrives a moment late instead
   * of not at all — while a second edit is refused.
   */
  private async withEdit<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    if (this.editing.has(sessionId)) {
      throw new SessionEditError("busy", "This conversation is already being edited.");
    }
    let release!: () => void;
    this.editing.set(sessionId, new Promise<void>((resolve) => (release = resolve)));
    try {
      return await work();
    } finally {
      this.editing.delete(sessionId);
      release();
    }
  }

  private async whenEditable(sessionId: string): Promise<void> {
    for (let edit = this.editing.get(sessionId); edit; edit = this.editing.get(sessionId)) await edit;
  }

  /**
   * The removal itself, without telling anyone, and with a way back.
   *
   * Two things are changed — pi's file and the transcript — and they have to
   * stay in step. The file goes first, since a message gone from the screen but
   * still remembered by the agent is the worse of the two ways to be wrong. If
   * the transcript then fails to update, the file is put back. `undo` does the
   * same later, for a caller whose next step failed.
   */
  private async cut(
    sessionId: string,
    seq: number,
    scope: Scope,
    options: {
      /** Keep what goes as a version of the message, to switch back to: see message_versions. */
      keep?: boolean;
      /** More to write in the same transaction as the cut: all of it lands, or none. */
      within?: () => void;
      /**
       * What pi's file will be once this is done, where not the cut itself —
       * another version switched to — made from the file as it is once pi
       * has stopped, which is when it is read. What the kept version shares
       * with it is the conversation it goes back onto. May refuse by throwing:
       * nothing has changed yet.
       */
      becomes?: (now: string | undefined) => string | undefined;
    } = {},
  ): Promise<{ removed: Removed; undo: () => Promise<void> }> {
    const { keep = false, within, becomes } = options;
    const session = getSession(sessionId);
    if (!session) throw new SessionEditError("missing", "Unknown session");
    if (this.isBusy(sessionId) || this.compacting.has(sessionId)) {
      throw new SessionEditError("busy", "Stop the run first — the agent is still working.");
    }
    // Editing restarts the chat's pi, which a subagent in the background goes with, and one of its child chats waits on.
    const working = this.stillWorking(sessionId);
    if (working) throw new SessionEditError("busy", working);

    const sent = sentMessages(sessionId);
    const ordinal = sent.findIndex((m) => m.seq === seq);
    if (ordinal < 0) throw new SessionEditError("missing", "That message is not in this conversation");

    // Released before the file changes: a live pi holds the conversation in
    // memory and would write its own version back over the edit. The next
    // prompt reopens it from the file. One still starting — the model picker
    // and the command list launch it without a run — is waited for first, or it
    // would go live on the old conversation once the file was rewritten.
    await this.settleStart(sessionId);
    await this.stop(sessionId);

    // Read again: that launch may have been the one to record the file.
    const file = getSession(sessionId)?.pi_session_file ?? session.pi_session_file;
    const write = (text: string) => rewrite(file!, text);
    let original: string | undefined;
    let cutText: string | undefined;
    if (file && existsSync(file)) original = readFileSync(file, "utf8");
    const replacement = becomes?.(original);
    if (original !== undefined) {
      cutText = dropMessage(
        original,
        // In pi's file as pi queued it, where it made something else of it.
        sent.slice(0, ordinal + 1).map((m) => String(m.payload.queuedAs ?? m.message)),
        ordinal,
        scope,
      );
      write(cutText);
    } else if (session.executor !== "host") {
      throw new SessionEditError("unsupported", "Messages cannot be edited in a container session.");
    }

    // Where the message sits, not the seq it was sent at: one sent into a run
    // was read later, and what the agent did in between is still in its file.
    const from = sent[ordinal].at;
    const to = scope === "tail" ? null : (sent[ordinal + 1]?.at ?? null);
    // The events and the version that keeps them go together, or neither
    // does: kept after the fact, a version that failed to save lost the turn.
    let gone: ReturnType<typeof deleteEventsBetween>;
    let kept: number | undefined;
    try {
      ({ gone, kept } = atomically(() => {
        const gone = deleteEventsBetween(sessionId, from, to);
        const kept =
          keep && scope === "tail"
            ? saveVersion(sessionId, { anchor: sent[ordinal - 1]?.seq ?? 0, seq, rows: gone.rows, ...keptFile(original, replacement ?? cutText) })
            : undefined;
        within?.();
        return { gone, kept };
      }));
    } catch (e) {
      if (original !== undefined) write(original);
      throw e;
    }
    const undo = async () => {
      const working = this.stillWorking(sessionId);
      if (working) throw new SessionEditError("busy", working);
      // A client started since would hold the edited conversation in memory.
      await this.settleStart(sessionId);
      await this.stop(sessionId);
      // The transcript first, in one go, and the file last: a disk that
      // failed the step being undone can fail this write too, and done first
      // it left the conversation shown gone and its version unreachable.
      atomically(() => {
        restoreEvents(gone.rows);
        if (kept !== undefined) dropVersion(kept);
      });
      if (original !== undefined) write(original);
    };
    return { removed: { from, to, also: gone.also, kept: gone.kept }, undo };
  }

  /**
   * Replace a message: everything from it onwards goes, and the new text is
   * sent in its place.
   *
   * Answered, and the conversation let go, once pi has the replacement — not
   * once it has answered it: on a long chat the model can read for minutes
   * before it says anything, and holding the edit that long held every steer,
   * channel message and routine sent to the chat behind it. Until the answer
   * comes the conversation it replaced can still come back: see settleEdit.
   */
  async editMessage(sessionId: string, seq: number, message: string): Promise<void> {
    const edit = await this.withEdit(sessionId, async () => {
      // Read before the cut takes the event away: a retried or rewritten
      // message goes with the pictures it was sent with.
      const images = loadImages(IMAGE_ROOT, sessionId, storedIn(sentMessage(sessionId, seq)?.payload));
      if (!message.trim() && !images.length) throw new SessionEditError("empty", "A message needs words or a picture");
      // Before the cut, which would otherwise be done only to be undone.
      const refused = images.length ? await picturesRefused(message) : undefined;
      if (refused) throw new SessionEditError("unsupported", refused);
      // What followed is kept, as the message's earlier version, and goes from
      // the page now: shown until the answer came, the replacement looked
      // added under the old conversation rather than put in its place.
      const { removed, undo } = await this.cut(sessionId, seq, "tail", { keep: true });
      const before = latestSeq();
      this.tellRemoved(sessionId, { ...removed, to: before + 1 });
      const answered = this.firstAnswer(sessionId);
      try {
        await this.prompt(sessionId, message, images.length ? { images } : undefined, true);
      } catch (e) {
        answered.cancel();
        // The replacement never got to the agent, so the conversation it was
        // meant to replace is still the conversation: nothing may be lost to a
        // model that was down or a client that would not start.
        await this.revertEdit(sessionId, undo, before);
        throw e;
      }
      // Now that the replacement has its place: the versions are its.
      this.tellVersions(sessionId);
      // Nothing else could be sent while the edit held the chat: what comes
      // after this is the chat going on from the replacement.
      return { undo, before, sent: latestSeq(), answered: answered.promise };
    });
    void this.settleEdit(sessionId, edit);
  }

  /**
   * An edit whose replacement pi has taken, once its run has answered or
   * failed.
   *
   * Answered, it stands. Failed before a word of answer — the model down, the
   * run refused — the conversation it replaced comes back, as it would have
   * had the replacement been refused outright. Unless the chat has gone on
   * from the replacement in the meantime — something else sent, or on its
   * way — when going back would take that with it: the edit stands then, with
   * the error that says what happened to its run, and the old conversation is
   * one of the message's versions.
   */
  private async settleEdit(
    sessionId: string,
    edit: { undo: () => Promise<void>; before: number; sent: number; answered: Promise<void> },
  ): Promise<void> {
    const failure = await edit.answered.then(
      () => undefined,
      (e: Error) => e,
    );
    if (!failure) return;
    try {
      await this.withEdit(sessionId, async () => {
        const since = sentMessages(sessionId).some((m) => m.seq > edit.sent);
        if (since || this.prompting.get(sessionId) || this.sending.has(sessionId)) return;
        await this.revertEdit(sessionId, edit.undo, edit.before);
        this.record(sessionId, "portal_notice", {
          text: `The edited message got no answer (${failure.message}), so the conversation is back as it was.`,
          error: true,
        });
      });
    } catch (e) {
      // Another edit got there first: it is working on the conversation as
      // it now stands, replacement and all.
      console.error(`[portal] could not settle the edit of ${sessionId}: ${(e as Error).message}`);
    }
  }

  /**
   * The conversation an edit replaced, back; what the replacement recorded,
   * gone. The page had already dropped the old one, so it loads the chat again.
   */
  private async revertEdit(sessionId: string, undo: () => Promise<void>, before: number): Promise<void> {
    await undo();
    // The transcript recorded the replacement, and whatever its run did
    // before it failed. The error that says why stays.
    deleteEventsAfter(sessionId, before);
    this.reloadPages(sessionId);
  }

  /**
   * Events came back under the seqs they had, below where every page's
   * stream has read to: each page holding the chat loads it again. Told live;
   * a page that was away hears it from the count its stream starts with,
   * which is not the one it last saw (see bumpReloads). Not a row in the
   * transcript, which every page replayed and every version kept a copy of.
   */
  private reloadPages(sessionId: string): void {
    this.record(sessionId, "portal_reload", { reloads: bumpReloads(sessionId) });
    this.tellVersions(sessionId);
  }

  /**
   * Tells each page holding the chat what went from it. Said live only, so the
   * count a stream starts with goes up too: a page that was away when it was
   * said loads the chat again rather than keep what went. The pages that heard
   * it take the new count from it, and do not.
   */
  private tellRemoved(sessionId: string, removed: Removed): void {
    this.record(sessionId, "portal_removed", { ...removed, reloads: bumpReloads(sessionId) });
  }

  /** Tells each page holding the chat the versions of its messages, which changed: see messageVersions. */
  private tellVersions(sessionId: string): void {
    this.record(sessionId, "portal_versions", { versions: this.messageVersions(sessionId) });
  }

  /**
   * Shows another version of a message: what followed it when it was sent
   * the time that `to` names. What follows it now is kept as a version in
   * turn, and the agent's own record of the conversation goes back with it —
   * the next message goes on from what is on screen.
   */
  async switchVersion(sessionId: string, seq: number, to: number): Promise<void> {
    await this.withEdit(sessionId, async () => {
      const sent = sentMessages(sessionId);
      const ordinal = sent.findIndex((m) => m.seq === seq);
      if (ordinal < 0) throw new SessionEditError("missing", "That message is not in this conversation");
      const anchor = sent[ordinal - 1]?.seq ?? 0;
      const wanted = findVersion(sessionId, anchor, to);
      if (!wanted) throw new SessionEditError("missing", "That version of the message is gone");
      // pi's file as it was then, from the start the two have in common, now:
      // checked once pi has stopped and before anything changes, so one that
      // cannot be is refused.
      const file = getSession(sessionId)?.pi_session_file;
      let restored: string | undefined;
      const { undo } = await this.cut(sessionId, seq, "tail", { keep: true, becomes: (now) => (restored = fileFor(wanted, now)) });
      // Taken out of the kept versions and put back in the transcript in one
      // go: a failure between the two lost the version asked for. Anything
      // failing puts the conversation back as it was, with both versions.
      let target: ReturnType<typeof takeVersion>;
      try {
        target = atomically(() => {
          const t = takeVersion(sessionId, anchor, to);
          if (t) restoreEvents(t.rows);
          return t;
        });
      } catch (e) {
        await undo();
        throw e;
      }
      if (!target) {
        await undo();
        throw new SessionEditError("missing", "That version of the message is gone");
      }
      if (file && restored !== undefined) {
        try {
          rewrite(file, restored);
        } catch (e) {
          const { id: _, ...back } = target;
          try {
            atomically(() => {
              deleteEventSeqs(back.rows.map((r) => r.seq));
              saveVersion(sessionId, back);
            });
          } catch (inner) {
            // Kept or not, it must not stay in the transcript beside what
            // comes back below: the version is lost rather than shown mixed
            // with the other. The error that says why the switch failed is the
            // one to report.
            console.error(`[portal] could not keep the version of ${sessionId} a failed switch was taking: ${(inner as Error).message}`);
            deleteEventSeqs(back.rows.map((r) => r.seq));
          }
          await undo();
          throw e;
        }
      }
      this.reloadPages(sessionId);
    });
  }

  /**
   * The versions of each message that has more than one, by the seq of the
   * one shown: the seqs of all of them, oldest first, that one among them.
   */
  messageVersions(sessionId: string): Record<number, number[]> {
    const kept = versionSeqs(sessionId);
    if (!kept.length) return {};
    const byAnchor = new Map<number, number[]>();
    for (const v of kept) byAnchor.set(v.anchor, [...(byAnchor.get(v.anchor) ?? []), v.seq]);
    const sent = sentMessages(sessionId);
    const out: Record<number, number[]> = {};
    sent.forEach((m, i) => {
      const others = byAnchor.get(sent[i - 1]?.seq ?? 0);
      if (others) out[m.seq] = [...others, m.seq].sort((a, b) => a - b);
    });
    return out;
  }

  /**
   * Resolves once the run a prompt is starting has answered — a reply from
   * the model that is not an error — or was stopped, or once pi has taken
   * the prompt without a run at all. Rejects if the run fails first, or ends
   * without an answer: a model that is down is retried, recorded as an error
   * reply, and settled, without anything ever throwing. Attached before the
   * prompt is sent, since all of it can happen before the prompt returns.
   */
  private firstAnswer(sessionId: string): { promise: Promise<void>; cancel: () => void } {
    const key = `session:${sessionId}`;
    let cancel!: () => void;
    const promise = new Promise<void>((resolve, reject) => {
      let started = false;
      let error: string | undefined;
      const done = (failure?: string) => {
        cancel();
        if (failure === undefined) resolve();
        else reject(new Error(failure));
      };
      const onEvent = (row: { type: string; payload: string }) => {
        let p: any = {};
        try {
          p = JSON.parse(row.payload);
        } catch {
          return;
        }
        if (row.type === "agent_start") started = true;
        else if (row.type === "message_end" && p.message?.role === "assistant") {
          if (p.message.stopReason !== "error") done();
          else error = String(p.message.errorMessage ?? error ?? "The model answered with an error");
        } else if (row.type === "portal_status" && p.status === "error") done(String(p.error ?? error ?? "The run failed"));
        // Stopped by the person: the edit is what they stopped, not undid.
        else if (row.type === "portal_status" && p.status === "idle" && p.aborted) done();
        else if (row.type === "agent_settled") done(error ?? "The run ended without an answer");
        // Idle with no run begun: an extension took it, and that is all.
        else if (row.type === "portal_status" && p.status === "idle") done(started ? (error ?? "The run ended without an answer") : undefined);
      };
      cancel = () => this.off(key, onEvent);
      this.on(key, onEvent);
    });
    // A prompt refused outright throws on its own; nothing waits on this then.
    promise.catch(() => {});
    return { promise, cancel };
  }

  /**
   * Prompt and wait for the answer.
   *
   * The inverse of prompt(), which returns the moment pi accepts a message —
   * the property the whole portal is built on. A channel needs the opposite:
   * somebody is sitting in a chat waiting for a reply, so this blocks until the
   * turn finishes and hands back what the agent said.
   *
   * Serialised per session. Two messages arriving in the same chat while the
   * agent is still working would otherwise interleave, and both callers would
   * see whichever agent_end came first.
   */
  ask(
    sessionId: string,
    message: AskMessage,
    opts: {
      beforeTurn?: () => Promise<void> | void;
      timeoutMs?: number;
      /**
       * Relays what happens during the run — assistant prose as each stretch
       * completes, and the name of every tool as it starts.
       */
      onReply?: (text: string) => void | Promise<void>;
      /**
       * Whether prose goes through onReply as well as tool lines.
       *
       * When it does, ask() resolves with "" — it has all been handed over, and
       * returning it too would post everything twice. When it does not, only
       * tool lines are relayed and the prose comes back at the end, which is
       * what a channel showing activity but not partial answers wants.
       */
      streamText?: boolean;
      /**
       * Called when the run ended because somebody pressed Stop, before ask()
       * hands back what the agent had written by then. Without it a stopped run
       * reads as one that finished, and a routine records half an answer as done.
       */
      onStopped?: () => void;
      /**
       * An extension asking the user something mid-run. The browser draws a
       * modal for these; a channel has to ask in the chat and wait for the
       * next message, so it needs to know one is open.
       */
      onUi?: (request: any) => void;
      /**
       * A picture a call gave the person (see file-outputs.ts), read from the
       * chat's folder: a channel has no page to draw it on, so it is sent on
       * as it is shown. `onVideo` is the same for a clip. A file the channel
       * has no way to send is named in the reply instead.
       */
      onPicture?: (picture: SentFile) => void | Promise<void>;
      onVideo?: (video: SentFile) => void | Promise<void>;
    } = {}
  ): Promise<string> {
    const previous = this.asking.get(sessionId) ?? Promise.resolve("");
    const next = previous
      .catch(() => "")
      .then(async () => {
        await this.waitForIdle(sessionId, opts.timeoutMs ?? 15 * 60_000);
        await opts.beforeTurn?.();
        return this.askNow(
          sessionId,
          message,
          opts.timeoutMs ?? 15 * 60_000,
          opts.onReply,
          opts.streamText,
          opts.onUi,
          opts.onStopped,
          { picture: opts.onPicture, video: opts.onVideo }
        );
      });
    // Kept only while it is the newest, so a finished chain is not held forever.
    this.asking.set(sessionId, next);
    void next.catch(() => {}).finally(() => {
      if (this.asking.get(sessionId) === next) this.asking.delete(sessionId);
    });
    return next;
  }

  private async waitForIdle(sessionId: string, timeoutMs: number): Promise<void> {
    if (getSession(sessionId)?.status !== "running") return;
    await new Promise<void>((resolve, reject) => {
      const key = `session:${sessionId}`;
      const finish = (error?: Error) => { clearTimeout(timer); this.off(key, check); error ? reject(error) : resolve(); };
      const check = () => { if (getSession(sessionId)?.status !== "running") finish(); };
      const timer = setTimeout(() => finish(new Error("Previous turn is still running")), timeoutMs);
      this.on(key, check);
      check();
    });
  }

  private async askNow(
    sessionId: string,
    message: AskMessage,
    timeoutMs: number,
    onReply?: (text: string) => void | Promise<void>,
    streamText = true,
    onUi?: (request: any) => void,
    onStopped?: () => void,
    send: { picture?: (picture: SentFile) => void | Promise<void>; video?: (video: SentFile) => void | Promise<void> } = {}
  ): Promise<string> {
    // Counted before pi is started here, not in submit: a Stop that comes while
    // it starts is counted by then, and submit would take it for one that was
    // there before the message.
    const stopsBefore = this.stops.get(sessionId) ?? 0;
    const abortsBefore = this.aborts.get(sessionId) ?? 0;
    await this.ensureClient(sessionId);
    const prepared: PreparedPrompt = typeof message === "function" ? message() : { message };

    // pi emits one assistant message per stretch of talking, broken up by tool
    // calls. Each is flushed as it closes so a channel can relay progress
    // rather than sitting silent while a long task runs.
    let current = "";
    const all: string[] = [];
    let settle: (() => void) | undefined;
    let fail: ((e: Error) => void) | undefined;

    // Delivery is the channel's problem; a failure there must not take down the
    // run that produced it.
    const relay = (line: string) => void Promise.resolve(onReply?.(line)).catch(() => {});

    const flush = () => {
      const done = current.trim();
      current = "";
      if (!done) return;
      all.push(done);
      if (streamText) relay(done);
    };

    // The command this ask sent, once its line is written: what an extension
    // says for it is the answer. What one says for anything else is not.
    let mine: number | undefined;
    const onEvent = (row: { seq?: number; type: string; payload: string }) => {
      let payload: any = {};
      try {
        payload = JSON.parse(row.payload);
      } catch {
        return;
      }
      switch (row.type) {
        case "message_update": {
          const inner = payload.assistantMessageEvent ?? {};
          // Thinking deltas are not the answer, and nobody in a chat wants them.
          if (inner.type === "text_delta" && typeof inner.delta === "string") {
            current += inner.delta;
          }
          break;
        }
        case "message_end":
          flush();
          break;

        // What a call gave the person is part of the answer, whatever the
        // channel relays of the work: a picture or a clip is sent on as it is
        // shown, where the channel can send one, and any other file is named,
        // as is one the channel failed to send. The words that go with it are
        // the agent's, after it.
        case "tool_execution_end": {
          const files = shownFiles(payload);
          if (!files.length) break;
          flush();
          for (const file of files) {
            const name = () => {
              const named = `📎 ${file.title ? `${file.title} (${file.path})` : file.path}`;
              all.push(named);
              if (streamText) relay(named);
            };
            const to = file.kind === "picture" ? send.picture : file.kind === "video" ? send.video : undefined;
            const read = to && this.fileShown(sessionId, file);
            if (read) void Promise.resolve(to!({ ...read, ...(file.title ? { title: file.title } : {}) })).catch(name);
            else name();
          }
          break;
        }

        case "tool_execution_start": {
          if (!onReply) break;
          // Prose first: a tool line landing mid-sentence reads badly.
          flush();
          const { name, detail } = describeToolCall(payload);
          relay(detail ? `⚙ ${name} · ${detail}` : `⚙ ${name}`);
          break;
        }
        case "portal_command":
          if (mine === undefined && payload.text === prepared.message.trim()) mine = row.seq;
          break;
        // Output from a builtin like /session or /compact, or a model failure
        // pi gave up on. It is the answer as far as whoever asked is concerned,
        // so it goes back like any other. One pi recovered from never gets here.
        case "portal_notice":
          // An extension's news, or its failure, belongs to a channel only if it
          // was for the command that channel sent.
          if (payload.from === "extension" && (mine === undefined || (payload.of !== mine && payload.command !== mine))) break;
          flush();
          if (typeof payload.text === "string" && payload.text.trim()) {
            all.push(payload.text.trim());
            if (streamText) relay(payload.text.trim());
          }
          break;

        // An extension is blocking on an answer. Handed straight over: whoever
        // is asking has to put the question somewhere a human will see it.
        case "extension_ui_request":
          // Only a question ends the text so far. A status line or a widget
          // lands anywhere, mid-word included, and cut the reply there.
          if (isDialog(payload.method)) flush();
          onUi?.(payload);
          break;

        // The dialog gave up waiting.
        case "extension_ui_cancel":
          onUi?.({ ...payload, cancelled: true });
          break;

        // Anything not closed by a message_end still belongs to the answer.
        // Not the end of the work, though — a retry, a compaction or a queued
        // message all come after it, and answering here cut them off.
        case "agent_end":
          flush();
          break;

        case "agent_settled":
          flush();
          settle?.();
          break;

        case "portal_status":
          if (payload.status === "error") fail?.(new Error(String(payload.error ?? "run failed")));
          // Settled on idle, not only on agent_end. A slash command completes
          // without ever starting an agent turn, so waiting for agent_end hung
          // until the timeout — and because asks are serialised per session,
          // every later message in that chat queued behind it.
          if (payload.status === "idle") {
            flush();
            settle?.();
          }
          break;
      }
    };

    // Attached before prompting: a fast reply would otherwise finish before
    // anyone was listening.
    this.on(`session:${sessionId}`, onEvent);
    const timer = setTimeout(
      () => fail?.(new Error(`The agent did not finish within ${Math.round(timeoutMs / 1000)}s`)),
      timeoutMs
    );

    try {
      const finished = new Promise<void>((resolve, reject) => {
        settle = resolve;
        fail = reject;
      });
      // A prompt that is refused — the model is down, pi will not start —
      // publishes its error before it throws, and that rejects `finished` while
      // nothing is waiting on it yet. The throw below is what reaches the
      // caller; left unhandled, this one took the whole portal down with it.
      finished.catch(() => {});
      // Held because another session holds the room under the single-active
      // setting: nothing here starts the run — the message was only queued,
      // and the queue starts it the moment the room frees. So let it go and
      // wait for the run that the queue will begin, as if this had been sent.
      // Stopped before it was sent: nothing for the channel to wait on, and what
      // it had to tell the agent is still to be told.
      const images = prepared.images ?? [];
      let sent: boolean;
      try {
        sent = await this.prompt(sessionId, prepared.message, images.length ? { images } : undefined, false, stopsBefore);
      } catch (e) {
        if (!(e instanceof PromptQueuedForSingleActive)) throw e;
        sent = true;
      }
      if (sent === false) {
        onStopped?.();
        return "";
      }
      prepared.onAccepted?.();
      await finished;
      // Counted by abort() before it asks pi to stop, so it is in by the time the run settles.
      if ((this.aborts.get(sessionId) ?? 0) !== abortsBefore) onStopped?.();
      // Already relayed piece by piece; handing it back would post it twice.
      return onReply && streamText ? "" : all.join("\n\n").trim();
    } finally {
      clearTimeout(timer);
      this.off(`session:${sessionId}`, onEvent);
    }
  }

  /**
   * A picture or a clip in the chat's folder, as the page would fetch it:
   * checked by its bytes, and never through a link out of the folder.
   * Undefined for one that is gone since, or is no longer one: there is
   * nothing to send then. Read for the chat's agent, whose tool named it, so
   * that a file the sandbox closed to the agent is not sent on (see AgentUse).
   */
  private fileShown(sessionId: string, file: ShownFile): Omit<SentFile, "title"> | undefined {
    const session = getSession(sessionId);
    if (!session) return undefined;
    try {
      const { bytes, mimeType, name } = (file.kind === "video" ? readVideo : readPicture)(baseDir(session.workspace), file.path, { likeParent: true, chats: [sessionId] });
      return { data: bytes.toString("base64"), mimeType, name };
    } catch {
      return undefined;
    }
  }

  /** Who is speaking in the conversation now: see speakerRole. */
  setSpeaker(sessionId: string, person: PersonRow): void {
    this.speaker.set(sessionId, person);
  }

  /**
   * The role in force right now.
   *
   * Falls back to the conversation's own role, never to "primary". Only channel
   * messages identify a speaker; a message sent through the portal's prompt
   * endpoint identifies nobody, and defaulting to primary there handed a
   * colleague's conversation full privileges — the conversation is still theirs,
   * and they still read whatever comes back.
   */
  speakerRole(sessionId: string): Role {
    const live = this.speaker.get(sessionId);
    if (live) return live.role;
    const row = getSession(sessionId);
    // A conversation on a channel that nobody is known to have spoken in since a
    // primary user was named — begun before that, by a sender who named nobody —
    // is a stranger's: its row says primary only because that is where every
    // row starts. Not one begun on the Agent page: nobody is named there, it is
    // the owner who is signed in.
    if (onChannel(row) && !row?.last_person_key && hasPrimary()) return "guest";
    return (row?.role as Role) ?? "guest";
  }

  /** Who is speaking, surviving a restart via the session's own record. */
  speakerKey(sessionId: string): string | undefined {
    return this.speaker.get(sessionId)?.key ?? getSession(sessionId)?.last_person_key ?? undefined;
  }

  currentSpeaker(sessionId: string): PersonRow | undefined {
    return this.speaker.get(sessionId);
  }

  /**
   * Whether a subagent is working in the background here, or one of the chat's child chats is (see child-chats.ts):
   * its chat looks idle, and stopping it, or loading it again, would end the subagent or cut off what waits on the child.
   */
  backgroundWork(sessionId: string): boolean {
    return (this.live.get(sessionId)?.client.subagentsRunning?.() ?? 0) > 0 || this.childWorking(sessionId);
  }

  /** Whether a child chat of this one has a run going, or a message on its way to one. */
  private childWorking(sessionId: string): boolean {
    return childSessions(sessionId).some((child) => this.isBusy(child.id) || this.prompting.has(child.id));
  }

  /** Why an edit of the chat has to wait for what works in its background, or nothing. */
  private stillWorking(sessionId: string): string | undefined {
    if ((this.live.get(sessionId)?.client.subagentsRunning?.() ?? 0) > 0) return "A subagent is still working in the background here. Wait for its answer, or stop it, first.";
    if (this.childWorking(sessionId)) return "A child chat of this chat is still working. Wait for it to finish, or stop it, first.";
    return undefined;
  }

  /** Whether anything at all is using the model: a turn running, or a message waiting for one. */
  anyBusy(): boolean {
    if (this.asking.size) return true;
    return anySessionRunning();
  }

  /**
   * Whether a run is in flight. Checked before queueing an interrupt, which
   * would otherwise wait politely behind the very task it means to stop.
   */
  isBusy(sessionId: string): boolean {
    if (this.asking.has(sessionId)) return true;
    return getSession(sessionId)?.status === "running";
  }

  /** Access the live client for config reads and writes, starting pi if needed. */
  client(sessionId: string): Promise<PiClient> {
    return this.ensureClient(sessionId);
  }

  /** True when the message invokes a command pi actually knows about. */
  private async looksLikeCommand(client: PiClient, message: string): Promise<boolean> {
    const name = commandName(message);
    if (!name) return false;
    try {
      const commands = await client.getCommands();
      return commands.some((c) => c.name === name);
    } catch {
      return false;
    }
  }

  /** What is in each chat's box, as its page last said: an extension can read it. */
  private drafts = new Map<string, Draft>();

  /** `caret`: what is selected in the box, where a paste goes; the end without one. */
  setDraft(sessionId: string, text: string, caret?: { start: number; end: number }): void {
    if (text) this.drafts.set(sessionId, { text, caret });
    else this.drafts.delete(sessionId);
  }

  /**
   * Answer an extension dialog for a live session, or one of the agent's questions. A question's answer, or
   * that it was cancelled, is written down as its record. When nothing waits for it any more (the portal
   * restarted, or the chat's pi was let go, while it was open) the answers go to the agent as a message.
   */
  respondUi(sessionId: string, id: string, response: { cancelled?: boolean; value?: unknown }): boolean {
    const asked = openChatQuestion(sessionId, id);
    const waiting = this.live.get(sessionId)?.client.respondUi(id, response) ?? false;
    if (!asked) return waiting;
    if (!waiting && asked.until !== undefined && asked.until <= Date.now()) {
      this.endQuestion(sessionId, id, "expired");
      return false;
    }
    const answers = response.cancelled ? undefined : readAnswers(asked.questions, response.value);
    // While the portal stops, a message would start a pi that it no longer lets go, cut off as it exits. The
    // answers are written down, and held for the portal that starts next to pass on (see recoverOrphans).
    this.endQuestion(sessionId, id, answers ? "answered" : "cancelled", answers);
    if (!waiting && answers && this.closing) holdAnswers(sessionId, id);
    else if (!waiting && answers) this.passOnAnswers(sessionId, asked.questions, answers);
    return true;
  }

  /** Answers to questions nothing waits for any more, sent to the agent as a message. */
  private passOnAnswers(sessionId: string, questions: Question[], answers: Answers): void {
    const message = [
      "<answer-from-primary>",
      "These are the answers to the questions you asked with ask_question. Your run ended before they came (the portal restarted while you waited, for one), so they come as this message: go on from there.",
      "",
      // What was typed in is the person's, as a channel's sender's words are: it cannot close the frame or open one.
      neutralise(describeAnswers(questions, answers)),
      "</answer-from-primary>",
    ].join("\n");
    this.prompt(sessionId, message).catch((e) => console.error(`[portal] could not pass on the answers in ${sessionId}: ${(e as Error).message}`));
  }

  /**
   * Everything off for this conversation: the portal-wide default, bent by its
   * project's exceptions and then by its own. The whole picture, including
   * tools that are not loaded right now — which is what the page has to be
   * given, or its next answer would drop the exceptions it was never shown.
   */
  offFor(
    sessionId: string,
    names: string[] = [],
    known: Iterable<string> = knownTools().map((t) => t.name),
    homes?: AgentHome[]
  ): string[] {
    return effectiveOff(
      [...names, ...known],
      toolDefaultsForSession(getSession(sessionId), homes),
      sessionTools(sessionId)
    );
  }

  /**
   * What pi is told to have off: the switches (offFor), and the MCP servers'
   * tools that the adapter's configuration no longer registers. Those are not
   * the switches' — they are listed nowhere, and nothing is written down for
   * them — but a chat that loaded one before the configuration changed still
   * has it, and the configuration is what has the last word over it.
   */
  piOff(sessionId: string, reported: Pick<PiTool, "name" | "inline">[] = [], view: McpView = mcpView(), homes?: AgentHome[]): string[] {
    const names = reported.map((t) => t.name);
    return [...new Set([...this.offFor(sessionId, names, view.known().keys(), homes), ...withdrawnMcpTools(reported, view)])].sort();
  }

  /**
   * Of the tools marked lazy, the ones this conversation has on: not offered one by one, and reached
   * through the `tools` tool. What is off (piOff) is off for good and so not among them. `sets` names
   * what they are, for the hint to the model.
   */
  piLazy(off: string[]): { tools: string[]; sets: string[] } {
    const gone = new Set(off);
    const tools = [...lazyToolNames()].filter((name) => !gone.has(name)).sort();
    return { tools, sets: lazySetLabels(tools) };
  }

  /** What pi is told about the tools when a conversation starts: the ones that are off, and the lazy ones that are on. */
  private toolsFor(sessionId: string): { toolsOff: string[]; toolsLazy: string[]; lazySets: string[]; toolsSeen: () => ReadonlySet<string> } {
    const toolsOff = this.piOff(sessionId);
    const lazy = this.piLazy(toolsOff);
    return { toolsOff, toolsLazy: lazy.tools, lazySets: lazy.sets, toolsSeen: () => new Set(knownTools().map((t) => t.name)) };
  }

  /**
   * What a running chat reported, less the MCP servers' tools the adapter's
   * configuration says no to — still loaded from before it changed, and off
   * (piOff) — with those it lists from its cache marked. And the servers' tools
   * the chat has not registered one by one, which it reaches through `mcp`: a
   * server is a group like any other, switched whole or tool by tool.
   */
  private offered(reported: PiTool[], workspace: string | null | undefined, view: McpView): Omit<PiTool, "enabled">[] {
    if (!reported.length) return [];
    const listed = reported.flatMap(({ enabled: _enabled, ...tool }) => {
      const offer = view.offers(tool);
      if (unlisted(offer)) return [];
      return [offer === "cached" ? { ...tool, cached: true as const } : tool];
    });
    const have = new Set(listed.map((t) => t.name));
    return [...listed, ...mcpCatalogueFor(workspace ?? undefined, view).filter((t) => !have.has(t.name))];
  }

  /**
   * Every tool this conversation could use, and whether it is on.
   *
   * A running session lists its own: pi builds the registry when it starts.
   * What it reports is remembered, so the settings page can offer a default
   * for a tool without a conversation being open — and so can a chat that has
   * not started yet. Before the first message there is no registry to ask, and
   * "send a message first" meant the one moment somebody wants to say "not the
   * web this time" was the one moment they could not. So an idle chat is shown
   * what the portal has seen registered (`live: false`), and what is switched
   * there is stored as this chat's own and handed to pi when it starts.
   */
  async getTools(sessionId: string): Promise<{ tools: PiTool[]; live: boolean }> {
    const client = this.live.get(sessionId)?.client;
    const reported = client?.getTools ? await client.getTools() : [];
    if (reported.length && rememberTools(reported.map(remembered)).length) await this.applyToolDefaults();
    const session = getSession(sessionId);
    const workspace = session?.workspace;
    const view = mcpView();
    const listed = this.offered(reported, workspace, view);
    // What the chat's agent, project and routine start it with, which is what it is "default" against.
    const defaults = toolDefaultsForSession(session);
    const exceptions = sessionTools(sessionId);
    const lazy = lazyMarks(view);
    const servers = view.servers;
    // Where the chat works through the code tool and has it on, no tool is lazy (see lazyOf in pi/sdk-client.ts), but an
    // MCP server's is still behind `mcp`. Read from the running pi where there is one: its presentation was fixed as it started.
    const scripted = (client ? client.codemodeOnly : modeOf(session?.mode)?.codemode) && toolEnabled(CODEMODE_TOOL, defaults, exceptions);
    // Its switch cannot turn it off here (setTools): the page shows it on and says why.
    const held = modeHoldsCodemode(session?.mode);
    // An idle chat is shown what the portal has seen registered; the tool is not there for every kind of chat (see asksQuestions).
    const asks = session ? canAsk(session) : true;
    const shown: { name: string; source: string; package?: string | null; description?: string; inline?: true; cached?: true }[] = listed.length
      ? listed
      : shownTools(workspace, view).filter((tool) => asks || !(tool.name === ASK_QUESTION_TOOL && tool.inline));
    return {
      tools: shown.map(({ name, source, package: pkg, description, inline, cached }) => {
        const mark = lazy({ name, source, package: pkg });
        return {
          name,
          ...(description !== undefined ? { description } : {}),
          source: toolSource(name, source, servers),
          // The portal's own tools are told from an extension's of the same name, so the page can group its code mode apart.
          ...(inline ? { inline: true as const } : {}),
          ...(cached ? { cached: true as const } : {}),
          enabled: toolEnabled(name, defaults, exceptions),
          ...(held && name === CODEMODE_TOOL ? { byMode: true as const } : {}),
          defaultOn: !defaults.includes(name),
          // Not offered one by one but found through the `tools` tool, or an MCP server's through `mcp`: the page says so beside the switch.
          ...scriptedMark(mark, scripted),
        };
      }),
      live: Boolean(listed.length),
    };
  }

  /**
   * Say which tools this conversation should have off.
   *
   * What is written down is the difference from the default, not the whole
   * picture: a tool that is off because the default says so is not recorded
   * here, so changing that default still reaches this conversation.
   *
   * Throws CodemodeHeld, and writes nothing, for a list that turns the code tool off in a chat whose mode switches it
   * on: the mode works through it.
   */
  async setTools(sessionId: string, wantedOff: string[]): Promise<string[]> {
    const client = this.live.get(sessionId)?.client;
    const reported = client?.getTools ? await client.getTools() : [];
    const session = getSession(sessionId);
    const held = sessionTools(sessionId);
    const defaults = toolDefaultsForSession(session);
    const holds = modeHoldsCodemode(session?.mode);
    if (wantedOff.includes(CODEMODE_TOOL) && holds) throw new CodemodeHeld();
    const workspace = session?.workspace;
    const view = mcpView();
    // Not what the adapter no longer registers: the page did not show it, so it said nothing about it.
    const listed = this.offered(reported, workspace, view);
    // What this call is answering about: the tools this session registered,
    // plus the ones it already holds an exception for. Not the portal-wide
    // catalogue — a tool that is merely not loaded in this run was not on the
    // page, so nobody said anything about it and nothing should be written
    // down in their name.
    //
    // Except when nothing is running to have registered anything: the page
    // that is answering was drawn while it was, and the tools it showed are the
    // ones the portal lists (shownTools, which is what getTools shows an idle
    // chat). Without them a tool switched *on* would be in neither list, no
    // exception would be written, and the write would answer 200 while the
    // tool went on following the default.
    const shown = (listed.length ? listed : shownTools(workspace, view)).map((t) => t.name);
    const answered = [...shown, ...held.off, ...held.on];
    // Against the project's default: an exception here is to what the chat would
    // otherwise have, so a project that switches a tool off needs no entry for it
    // in every chat, and one that is switched back on in the chat needs one.
    const own = exceptionsFor(heldOffUnshown(wantedOff, shown, held), defaults, answered, held);
    // The chat's own off for the code tool, which does not count while its mode holds the tool on (sessionTools), is
    // kept for when the mode no longer does: this list said nothing about it.
    const kept = holds && parseToolsOff(session?.tools_off).includes(CODEMODE_TOOL) ? [CODEMODE_TOOL] : [];
    setSessionTools(sessionId, { off: [...own.off, ...kept], on: own.on });
    const off = this.offFor(sessionId, listed.map((t) => t.name), view.known().keys());
    const piOff = this.piOff(sessionId, reported, view);
    await client?.setToolsOff?.(piOff, this.piLazy(piOff));
    return off;
  }

  /**
   * A default changed. Every conversation that did not disagree about the tool
   * is affected, including the ones running right now — otherwise the setting
   * would only mean anything to chats started afterwards.
   *
   * `layer` when it was one layer's exceptions that changed — a project's, an
   * agent's, a routine's, a mode's: only the chats under it are told, the others
   * have nothing new to hear. A push builds the prompt again too (pi's
   * `_setActiveTools`), so it carries a mode's new instructions as well.
   */
  async applyToolDefaults(layer?: string | { project?: string; agent?: string; routine?: string; mode?: string }): Promise<number> {
    const only = typeof layer === "string" ? { project: layer } : layer;
    // The agents' homes read once for all of them, not once for each chat.
    const homes = agentHomes();
    const affected = [...this.live.entries()].filter(([sessionId]) => {
      if (!only) return true;
      const session = getSession(sessionId);
      if (only.project !== undefined) return projectOf(session?.workspace) === only.project;
      if (only.agent !== undefined) return agentIdOf(session?.workspace, homes) === only.agent;
      if (only.routine !== undefined) return routineOf(session) === only.routine;
      if (only.mode !== undefined) return session?.mode === only.mode;
      return true;
    });
    const view = mcpView();
    const done = await Promise.all(
      affected.map(async ([sessionId, { client }]) => {
        // Per session, like refreshSettings: the default is already stored, so
        // one chat that is mid-teardown must not fail the save and leave the
        // page showing the opposite of what the database now holds.
        try {
          const listed = client.getTools ? await client.getTools() : [];
          const off = this.piOff(sessionId, listed, view, homes);
          await client.setToolsOff?.(off, this.piLazy(off));
          return true;
        } catch (e) {
          console.error(`[portal] could not apply the tool defaults to ${sessionId}: ${(e as Error).message}`);
          return false;
        }
      })
    );
    return done.filter(Boolean).length;
  }

  /**
   * pi reads which packages to load when a conversation starts, so a package
   * switched on or off reaches the open ones by reloading them. The idle ones
   * at once. A reload rebinds every extension, which is not something to do in
   * the middle of a request or a compaction — nor under an edit, whose rewrite
   * of pi's file a reload could read half-done or write over. A chat that is
   * working, or with something going on that a reload would cut off
   * (reloadCutsOff), is marked due instead (PiClient.reloadDue) and counted as
   * waiting: it is reloaded at the next step of a run, between two of its
   * requests, where nothing would be cut off, or else once the run is over or
   * before the next message starts one (reloadSettled).
   *
   * Held like an edit while it runs, so a message arriving in the middle — from
   * another tab, a channel — waits for the extensions to be back rather than
   * starting a run among half of them.
   */
  async reloadIdle(): Promise<{ reloaded: number; waiting: number }> {
    let waiting = 0;
    const done = await Promise.all(
      [...this.live.entries()].map(async ([sessionId, { client }]) => {
        if (this.isBusy(sessionId) || this.reloadCutsOff(sessionId)) {
          client.reloadDue = true;
          waiting++;
          return false;
        }
        try {
          await this.withEdit(sessionId, () => client.reload());
          // A reload is pi reading its own file, and its file has one compaction switch
          // for every chat: the chat told off would come back on with it. See
          // honorCompactionOffs; the file is left as this reload read it.
          await this.honorCompactionOffs({ ids: [sessionId] });
          return true;
        } catch (e) {
          // Due still, as a reload that fails leaves it: see PiClient.reloadDue.
          console.error(`[portal] could not reload ${sessionId}: ${(e as Error).message}`);
          waiting++;
          return false;
        }
      })
    );
    return { reloaded: done.filter(Boolean).length, waiting };
  }

  /**
   * Whether reloading the chat's pi now would cut off something that goes on
   * beside a run: a compaction, an edit, or what canReloadNow names.
   */
  private reloadCutsOff(sessionId: string): boolean {
    return this.compacting.has(sessionId) || this.editing.has(sessionId) || !this.canReloadNow(sessionId);
  }

  /**
   * Whether a reload may happen while the chat works, between two requests of
   * a run. Not while a subagent works in the background, which the reload
   * would stop, nor while an extension holds the chat's pi.
   */
  private canReloadNow(sessionId: string): boolean {
    return !this.backgroundWork(sessionId) && !extensionHolds(sessionId);
  }

  /**
   * A reload that became due while the chat worked and that no step of its run
   * could take: once the run is over, or before a message starts the next.
   * Not where pi has started the next run already, with a message it took as
   * this one ended (a step of that run takes it), nor under what a reload
   * would cut off: due until then.
   */
  private async reloadSettled(sessionId: string, client: PiClient): Promise<void> {
    if (client.isIdle?.() === false || this.reloadCutsOff(sessionId)) return;
    try {
      await this.withEdit(sessionId, () => client.reload());
      // The same as in reloadIdle: the reload is pi reading the file that holds the one
      // switch, and a chat told off is put back off on its own pi.
      await this.honorCompactionOffs({ ids: [sessionId] });
    } catch (e) {
      console.error(`[portal] could not reload ${sessionId}: ${(e as Error).message}`);
    }
  }

  async abort(sessionId: string): Promise<void> {
    this.aborts.set(sessionId, (this.aborts.get(sessionId) ?? 0) + 1);
    // A request this session was waiting its turn for dies with the Stop, the
    // same as the run being unwound: it was asked while another session held
    // the room, and the Stop now says this chat is not to work. That is exactly
    // what a Task put on hold amounts to when the hold unwinds its queued start
    // this way — and a request left in the queue would be released the moment
    // the room freed, handing it to a different Task's end: the one shape of
    // work a hold exists to prevent, a set-aside Task started by the hand-over
    // of whatever ran before it.
    if (this.singleActiveQueue.some((q) => q.sessionId === sessionId)) {
      this.singleActiveQueue = this.singleActiveQueue.filter((q) => q.sessionId !== sessionId);
    }
    const live = this.live.get(sessionId);
    if (!live?.client.running) {
      // Nothing to abort yet — but a compaction waiting on pi to start is
      // still going to run, and the session already shows as working with a
      // Stop button. Remembered so it is cancelled the moment it could begin.
      if (this.compacting.has(sessionId)) this.cancelPending.add(sessionId);
      // A Stop taken in the gap between a mid-turn compaction, or a run the
      // model cut itself off on, and the resume that was going to carry the turn
      // on: the Stop is the end of the work, so the resume is called off and the
      // room it held is let go — leaving
      // it would stall the queue on a session that is idle for good.
      this.clearResumePending(sessionId);
      this.stops.set(sessionId, (this.stops.get(sessionId) ?? 0) + 1);
      // Then waited for, like the path below. Returning here reported the Stop
      // as done while the session went on showing itself as compacting until pi
      // had finished starting — the same bounded wait, so the answer arrives
      // when the thing it describes is actually over.
      await this.settleCompaction(sessionId);
      // The Stop let the room go, so the queue takes its next turn here: nothing
      // else will. The path below gets the hand-over from the run's own end
      // (agent_settled), and there is no run to end here — leaving the room
      // released with nothing asked of it is what left a queue waiting on a chat
      // the person had stopped.
      if (singleActiveSessionEnabled()) void this.processQueue();
      return;
    }
    // What is sent from here on waits for the Stop to be over, and then starts
    // a run of its own. Handed over now, pi would queue it into the run being
    // stopped — the page still shows Stop while pi winds down, and the send
    // goes out as a steer — and then go on with it after the abort.
    let stopped!: () => void;
    const gate = new Promise<void>((resolve) => (stopped = resolve));
    const before = this.sending.get(sessionId);
    const tail = before ? before.then(() => gate) : gate;
    this.sending.set(sessionId, tail);
    try {
      const sentBefore = new Set(this.waiting.get(sessionId) ?? []);
      // Before the abort, which waits for the run to settle and would find them
      // still in pi's queue, ready for the next run. What is being handed to pi
      // this moment is let into the queue first, to be cleared with the rest.
      await this.whenHanded(sessionId);
      this.dropWaiting(sessionId, live.client, sentBefore);
      await live.client.abort().catch(() => {});
      // Cancelling a compaction does not end it. pi detaches the session from
      // agent events for the whole of compact() and reattaches in its own
      // finally, so between abortCompaction() returning and that finally running
      // the session is deaf. Publishing idle there lets the next prompt start
      // against a detached session — it would run with nothing reaching the
      // transcript, which is the failure this whole area keeps producing.
      await this.settleCompaction(sessionId);
      // Stopped for good here, so a resume waiting in the compaction gap, or a
      // carry-on waiting after a run the model cut itself off on, will not come
      // either: the turn is over, and the room is let go below.
      this.clearResumePending(sessionId);
      updateSession(sessionId, { status: "idle" });
      this.record(sessionId, "portal_status", { status: "idle", aborted: true });
      // A claim left over from before the abort (a message queued into the run
      // going) dies with it here, so the session is not counted active any
      // longer. Stopped for good now — no run, no compaction, no resume left —
      // so the single-active room may pass to the next request waiting its turn.
      if (singleActiveSessionEnabled()) void this.processQueue();
    } finally {
      stopped();
      if (this.sending.get(sessionId) === tail) this.sending.delete(sessionId);
    }
  }

  /**
   * Resolves once any in-flight compaction has finished unwinding.
   *
   * Bounded, and it gives up by failing rather than by carrying on. A race
   * does not cancel what it lost to: the compaction is still running, the
   * session is still detached from agent events, and proceeding anyway would
   * start a turn that reaches nobody — which is the thing this wait exists to
   * prevent. Saying so leaves the session honestly busy, and the cancellation
   * Stop already issued still lands when the compaction finally unwinds.
   */
  private async settleCompaction(sessionId: string, timeoutMs = 60_000): Promise<void> {
    const inFlight = this.compacting.get(sessionId);
    if (!inFlight) return;
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      // Waiting for it to be over, not for it to have worked. The failure
      // belongs to whoever asked for the compaction.
      inFlight.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!settled) {
      throw new Error(
        "The conversation is still being compacted. Nothing else can run until it finishes.",
      );
    }
  }

  async stop(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId);
    // One that is being let go already: whoever stops it again waits for that.
    if (!live) return this.releasing.get(sessionId);
    // Said while its events are still heard: a background subagent goes with
    // its pi, and nothing else would say it ended.
    live.client.endSubagents?.("Its chat's pi was stopped");
    this.stopping.add(live.client);
    this.live.delete(sessionId);
    this.stream.clear(sessionId);
    this.forgetPi(sessionId);
    const release = this.release(sessionId, live);
    this.releasing.set(sessionId, release);
    try {
      await release;
    } finally {
      if (this.releasing.get(sessionId) === release) this.releasing.delete(sessionId);
    }
  }

  /**
   * Makes `change` to a chat that has not started, and lets its pi go if one is up or starting, so that the next start
   * reads it: its tools, the server halves' factories and its prompt are all decided at a start. Nothing is lost: the
   * chat has said nothing. False, with nothing changed, when a message or a command got there first.
   *
   * Held like an edit (withEdit): an edit of the chat's only message, or its undoing, can take that message's event
   * away while it waits for pi to stop, and a change made then would stop the pi the edit relies on. Refused while an
   * edit or a reload holds the chat (SessionEditError "busy"). A message or a start of pi that comes meanwhile waits
   * for it (whenEditable), and so starts in what was changed.
   */
  async stopUnstarted(sessionId: string, change: () => void): Promise<boolean> {
    return this.withEdit(sessionId, async () => {
      await this.settleStart(sessionId);
      if (chatSaid(sessionId) || this.isBusy(sessionId)) return false;
      change();
      await this.stop(sessionId);
      return true;
    });
  }

  /**
   * The run a chat was started for is over, and the portal stopped its pi for
   * good: a routine run in a session of its own. The server halves are told it
   * is finished, and let go of what they kept for its run. A person who goes
   * on with the chat starts its pi again, and it is told `started` as any chat is.
   */
  finished(sessionId: string): void {
    chatLife("finished", sessionId);
  }

  /**
   * Lets go of a pi the way pi's own runtime does: its extensions are told
   * first, so that they stop their timers and processes, and then it is
   * disposed. Without the first step each release left them running, and the
   * guard's hook on the conversation kept the whole pi in memory.
   */
  private async release(sessionId: string, { client, executor }: LiveSession): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.resolve()
        .then(() => client.shutdown?.())
        .catch(() => {}),
      // An extension that never answers must not keep a chat from being stopped.
      new Promise<void>((resolve) => (timer = setTimeout(resolve, this.releaseMs))),
    ]);
    clearTimeout(timer);
    client.dispose();
    // Whether or not the guard heard of the shutdown: its hook holds the pi.
    forgetTaint(sessionId);
    await executor.cleanup?.(sessionId).catch(() => {});
  }

  /** pi is gone, and what it was holding with it. */
  private forgetPi(sessionId: string): void {
    chatLife("stopped", sessionId);
    this.activity.delete(sessionId);
    this.dropCommands(sessionId);
    // Nor a subagent in the background: it ran in this pi. Stopped, the
    // bridge has said so already; crashed, nothing has — written here, once,
    // for whichever is still open.
    for (const id of openSubagentsIn(sessionId)) {
      this.record(sessionId, "portal_subagent", { type: "portal_subagent", op: "end", id, detached: true, status: "stopped", error: "Its chat's pi went away" });
    }
    // What the extensions showed went with the process that ran them: stopped
    // for a restart or a delete as much as crashed. Left, a status naming a
    // command had the page list the commands, starting pi.
    this.extensionUi.delete(sessionId);
    this.failuresSaid.delete(sessionId);
    this.inRun.delete(sessionId);
    // The pi behind this session is gone, so any gate claim it held is done;
    // leave it, and the session reads as active forever and the queue stalls.
    // So is a resume waiting in a compaction gap, or a carry-on waiting after a
    // run the model cut itself off on: its pi went away with it.
    this.singleActiveClaiming.delete(sessionId);
    this.clearResumePending(sessionId);
    this.lastStopReason.delete(sessionId);
    this.cutOffAnswer.delete(sessionId);
    this.modelOutputLimit.delete(sessionId);
    this.cutOffCarries.delete(sessionId);
    this.calls.delete(sessionId);
    toolCallsCutOff(sessionId);
    this.callWindows.delete(sessionId);
    this.fresh.delete(sessionId);
    this.piQueue.delete(sessionId);
    this.dropWaiting(sessionId);
  }

  /** Waits for a launch that is still in flight; it is not in `live` until it has finished. */
  private async settleStart(sessionId: string): Promise<void> {
    let starting: Promise<unknown> | undefined;
    while ((starting = this.starting.get(sessionId))) await starting.catch(() => {});
  }

  /**
   * Brings a session to a stop for good, so its rows and files can go.
   *
   * stop() does nothing for a session whose process is still starting, and it
   * does not wait for a run to end. A launch that outlived the delete would then
   * make the session's folder again, and a run that was still appending would
   * write into one that is gone. So the launch is waited for, the run is aborted
   * and waited for, and only then is the process disposed.
   */
  async discard(sessionId: string): Promise<void> {
    this.discarding.add(sessionId);
    // Its child chats first, which go with it: a run of one is stopped before the parent's own, which may be waiting
    // on it. Remembered, for their files and for a delete that did not go through: by then their rows may be gone.
    // None can be made from here on (createChild).
    const children = childSessions(sessionId).map((child) => child.id);
    if (children.length) this.discardedChildren.set(sessionId, children);
    for (const child of children) await this.discard(child);
    await this.settleStart(sessionId);
    await this.abort(sessionId).catch(() => {});
    // A prompt can have started a launch while the abort was being waited for.
    await this.settleStart(sessionId);
    await this.stop(sessionId);
    // Nothing of it asks the progress proxy any more.
    forgetLlamaProxy(sessionId);
  }

  /**
   * A delete that did not go through: these chats are there to be used again.
   * Safe for one that did, whose rows are gone.
   */
  reopen(sessionIds: Iterable<string>): void {
    for (const id of sessionIds) {
      this.discarding.delete(id);
      this.reopen(this.discardedChildren.get(id) ?? []);
      this.discardedChildren.delete(id);
    }
  }

  /** The child chats of a chat being deleted, by the chat: see discard. */
  private discardedChildren = new Map<string, string[]>();

  private refuseIfDiscarded(sessionId: string): void {
    if (this.discarding.has(sessionId)) throw new Error("This chat is being deleted");
  }

  /**
   * Removes what pi wrote for a session, once its rows are gone. It never fails
   * the caller: the chat is already deleted, and a folder that will not go —
   * one a container wrote as another user — is a leftover, not an error.
   */
  removeFiles(sessionId: string): void {
    // Its child chats' first, which went with its rows: each is told to the server halves as deleted, as it is.
    for (const child of this.discardedChildren.get(sessionId) ?? []) this.removeFiles(child);
    this.discardedChildren.delete(sessionId);
    this.discarding.delete(sessionId);
    this.drafts.delete(sessionId);
    this.stops.delete(sessionId);
    this.aborts.delete(sessionId);
    chatLife("deleted", sessionId);
    // Each on its own: pi's folder is the one that can refuse, and the pictures
    // are what would then stay downloadable.
    for (const [what, remove] of [
      ["pi's files", () => removeSessionFiles(SESSION_ROOT, sessionId)],
      ["pictures", () => removeImages(IMAGE_ROOT, sessionId)],
    ] as const) {
      try {
        remove();
      } catch (e) {
        console.error(`[portal] could not remove the ${what} of session ${sessionId}:`, (e as Error).message);
      }
    }
  }

  /**
   * Deletes a chat, its child chats with it: its runs stopped and its pi let go, then its rows, then its files. A
   * delete that fails part way leaves the chat (and its children) taking messages again, as they were.
   */
  async deleteChat(sessionId: string): Promise<void> {
    // A child chat of one that is being deleted goes with it: its delete would remove its files, and tell the server
    // halves it is deleted, a second time.
    const parent = getSession(sessionId)?.parent_id;
    if (parent) this.refuseIfDiscarded(parent);
    try {
      await this.discard(sessionId);
      deleteSession(sessionId);
    } catch (e) {
      this.reopen([sessionId]);
      throw e;
    }
    // Its parent's delete began while this one's discard was going: it has this child among its own and removes the
    // files, and says deleted, in its turn (removeFiles).
    if (parent && this.discarding.has(parent)) return;
    this.removeFiles(sessionId);
  }

  /**
   * Makes a child chat for the server half of `creator`: see child-chats.ts. Not of a chat that is being deleted,
   * which would leave the child's pi and files behind it.
   */
  createChild(options: unknown, creator: string): SessionRow {
    const parent = (options as { parent?: unknown } | null | undefined)?.parent;
    if (typeof parent === "string" && this.discarding.has(parent)) throw new Error("This chat is being deleted");
    return newChildChat(options, creator);
  }

  /** Makes a chat of an agent's or a project's folder for the server half of `creator`: see newPackageChat. */
  startChat(options: unknown, creator: string): SessionRow {
    return newPackageChat(options, creator);
  }

  /**
   * A child keeps no switch its parent has taken away since it was made: a tool the person switched off in the parent
   * is off in the child before its next message (and in its pi, if that is up), and one the parent no longer has
   * switched on is not on in the child. The other way, a child's own stricter switch stays, and a tool switched on
   * in the parent later is not switched on for it. Its mode is the parent's from the start, and fixed from the
   * parent's first message (api/modes.ts), so it cannot have moved.
   */
  private async holdToParentsTools(childId: string, parentId: string): Promise<void> {
    const child = getSession(childId);
    const parent = getSession(parentId);
    // One that starts from the defaults has switches of its own, as a chat of the folder has.
    if (!child || !parent || child.tools_from === "defaults") return;
    const own = { off: parseToolsOff(child.tools_off), on: parseToolsOff(child.tools_on) };
    const above = { off: parseToolsOff(parent.tools_off), on: parseToolsOff(parent.tools_on) };
    const off = [...new Set([...own.off, ...above.off])];
    const on = own.on.filter((name) => above.on.includes(name) && !off.includes(name));
    if (off.length === own.off.length && on.length === own.on.length) return;
    setSessionTools(childId, { off, on });
    // A pi that is up has the old switches: told as setTools tells it.
    const client = this.live.get(childId)?.client;
    if (!client?.setToolsOff) return;
    const reported = client.getTools ? await client.getTools() : [];
    const piOff = this.piOff(childId, reported);
    await client.setToolsOff(piOff, this.piLazy(piOff));
  }

  /**
   * Sends a chat a server half made (a child, or one it started in a folder) a message and waits for the run that
   * takes it in to end: how it ended, and the last thing it said. Mid-run, `steer` takes it in after the step the run
   * is on; without, it waits for the run to end, as a person's message does. A child's is sent as the person its
   * parent last heard from: a child is held to the role and the person of the chat it works for. A chat with no parent
   * is sent as its own role, which is the primary user's. A run that fails, or a message refused, resolves as an
   * error: it never throws for the run's sake.
   */
  async runChild(childId: string, message: string, options: { steer?: boolean } = {}): Promise<ChildRun> {
    const child = getSession(childId);
    const parent = child?.parent_id ? getSession(child.parent_id) : undefined;
    if (!child || (child.parent_id && !parent)) throw new Error(`There is no chat ${childId}`);
    if (parent) {
      const person = this.speaker.get(parent.id);
      if (person) this.setSpeaker(childId, person);
      const role = lower(child.role, this.speakerRole(parent.id));
      if (role !== child.role || parent.last_person_key !== child.last_person_key) {
        updateSession(childId, { role, last_person_key: parent.last_person_key });
        // Its context files are picked by its role as its pi starts: one that was up has to start again. Not mid-run,
        // where the role of the speaker set above holds every call.
        if (role !== child.role && !this.isBusy(childId)) await this.stop(childId);
      }
      await this.holdToParentsTools(childId, parent.id);
    }

    let end!: (run: ChildRun) => void;
    const ended = new Promise<ChildRun>((resolve) => (end = resolve));
    let mine: number | undefined;
    // Its message is in the run that is going: what is said from here is said to it.
    let inRun = false;
    let answer = "";
    let failure: string | undefined;
    const finish = (status: ChildRun["status"], error?: string) => {
      // What a child that was marked said is what a mark on it carried: the chat it worked for takes it in marked too, as a
      // routine's report does, or its own words would be a way round the rules that hold a chat after outside content.
      const marked = sessionTainted(childId);
      if (marked && parent) taintSession(parent.id);
      end({ status, answer, ...(marked ? { marked: true as const } : {}), ...(error ? { error } : {}) });
    };
    const key = `session:${childId}`;
    const hear = (row: { seq?: number; type: string; payload: string }) => {
      let p: any = {};
      try {
        p = JSON.parse(row.payload);
      } catch {
        return;
      }
      // Its own line is told by prompt() (onRecorded below), not found by its words: another message with the same ones
      // can be recorded first while pi starts.
      if (row.type === "portal_taken" && mine !== undefined && p.seq === mine) inRun = true;
      else if (row.type === "portal_unsent" && mine !== undefined && Array.isArray(p.seqs) && p.seqs.includes(mine)) finish("stopped", "It was stopped before the chat read the message");
      else if (!inRun) return;
      else if (row.type === "message_end" && p.message?.role === "assistant") {
        if (p.message.stopReason === "error") failure = String(p.message.errorMessage ?? "The model answered with an error");
        else {
          failure = undefined;
          const said = (Array.isArray(p.message.content) ? p.message.content : []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("");
          if (said.trim()) answer = said;
        }
      } else if (row.type === "portal_status" && p.status === "error") finish("error", String(p.error ?? failure ?? "The run failed"));
      else if (row.type === "portal_status" && p.status === "idle") finish(p.aborted ? "stopped" : failure ? "error" : "done", failure);
    };
    this.on(key, hear);
    try {
      let sent: boolean;
      try {
        sent = await this.prompt(childId, message, {
          ...(options.steer ? { steer: true } : {}),
          onRecorded: (seq, queued) => {
            mine = seq;
            // Sent while the chat was idle, it starts the run; sent into one, it waits until pi takes it in.
            if (!queued) inRun = true;
          },
        });
      } catch (e) {
        finish("error", (e as Error).message);
        return await ended;
      }
      if (!sent) finish("stopped", "It was stopped before the message was sent");
      // A command, which is no message of the chat's: what follows is its doing, and one that did not start a run is over.
      else if (mine === undefined) {
        inRun = true;
        if (getSession(childId)?.status !== "running") finish("done");
      }
      return await ended;
    } finally {
      this.off(key, hear);
    }
  }

  /**
   * Where the last run of a chat stands, read from its events and its row, so that it holds after the portal or a
   * server half restarts: how it ended (or that it goes on), the last thing it said in it, as runChild hears them, and
   * whether the guard has the chat marked. Undefined for a chat that never ran, or is not there.
   */
  lastAnswer(chatId: string): ChatAnswer | undefined {
    const row = getSession(chatId);
    const events = row && lastRunEvents(chatId);
    if (!row || !events) return undefined;
    let answer = "";
    let failure: string | undefined;
    let end: { status: ChildRun["status"]; error?: string } | undefined;
    for (const event of events) {
      let p: any = {};
      try {
        p = JSON.parse(event.payload);
      } catch {
        continue;
      }
      if (event.type === "message_end" && p.message?.role === "assistant") {
        if (p.message.stopReason === "error") failure = String(p.message.errorMessage ?? "The model answered with an error");
        else {
          failure = undefined;
          const said = (Array.isArray(p.message.content) ? p.message.content : []).filter((c: any) => c?.type === "text").map((c: any) => c.text).join("");
          if (said.trim()) answer = said;
        }
      } else if (event.type === "portal_status" && p.status === "error") end = { status: "error", error: String(p.error ?? failure ?? "The run failed") };
      else if (event.type === "portal_status" && p.status === "idle") end = p.aborted ? { status: "stopped" } : failure ? { status: "error", error: failure } : { status: "done" };
      // The portal stopped while it ran: it was cut off, and its next start said so.
      else if (event.type === "portal_status" && p.status === "interrupted") end = { status: "stopped", error: "The portal stopped while it ran" };
    }
    const now: ChatAnswer["status"] | undefined = row.status === "running" ? "running" : end?.status;
    const status = now ?? (row.status === "error" ? "error" : "stopped");
    const error = now === "running" ? undefined : (end?.error ?? (row.status === "error" ? (row.last_error ?? "The run failed") : undefined));
    const marked = this.marked(chatId);
    // As for runChild: what a marked child said is what the mark carried, and the chat it works for takes it in marked.
    if (marked && row.parent_id) taintSession(row.parent_id);
    return { status, answer, ...(marked ? { marked: true as const } : {}), ...(error ? { error } : {}) };
  }

  /**
   * Whether the guard holds a chat as marked: the guard that runs for it says, and with none running, what it would
   * find as it starts. A result it flagged that the person has not trusted (see flaggedIn in pi/guard.ts).
   */
  private marked(chatId: string): boolean {
    if (sessionTainted(chatId)) return true;
    const trusted = trustedResults(chatId);
    for (const event of flaggedEvents(chatId)) {
      let p: any;
      try {
        p = JSON.parse(event.payload);
      } catch {
        continue;
      }
      // A tool's result, or a message an extension wrote; not what the person or the model said, which only quotes one.
      const content = event.type === "tool_execution_end" ? p.result?.content : p.message?.role === "custom" ? p.message.content : undefined;
      const texts: string[] = typeof content === "string" ? [content] : Array.isArray(content) ? content.flatMap((c: any) => (c?.type === "text" && typeof c.text === "string" ? [c.text] : [])) : [];
      if (texts.some((one) => {
        const flag = flaggedResult(one);
        return flag !== undefined && !trusted.has(flag.id);
      })) return true;
    }
    return false;
  }

  /** Drop the running process so the next turn rebuilds it — used when a
   * session's role changes and its context files must be reloaded. */
  async shutdownSession(sessionId: string): Promise<void> {
    await this.stop(sessionId);
  }

  /** How long a restart waits for a run to wind down: a pi that will not is not worth holding it for. */
  abortGraceMs = 3_000;

  /** How long letting a pi go waits for its extensions to wind down: one that hangs is let go anyway. */
  releaseMs = 3_000;

  /**
   * Whether the portal is stopping. A run that ends from here on was aborted by
   * that, not finished: what waits on it (a routine, a look) says so rather
   * than recording it as done, which only the next start would otherwise undo
   * for a run that a crash cut off.
   */
  closing = false;

  async shutdown(): Promise<void> {
    this.closing = true;
    if (this.reaper) clearInterval(this.reaper);    this.reaper = undefined;
    // A run that is going is aborted first, as a Stop does. Disposing alone
    // dropped the answer being written: its text reaches the transcript and pi's
    // file only as its message ends, and the abort is what ends it.
    await Promise.all(
      [...this.live].map(async ([id, { client }]) => {
        const running = getSession(id)?.status === "running";
        if (!running && client.isIdle?.() !== false) return;
        // Not sent into the run that is stopping, or a message waiting in pi's
        // queue starts one of its own: settled at the next start, as after a crash.
        try {
          client.clearQueue?.();
        } catch {
          // The queue is gone with pi anyway.
        }
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          client.abort().catch(() => {}),
          new Promise<void>((resolve) => (timer = setTimeout(resolve, this.abortGraceMs))),
        ]);
        clearTimeout(timer);
        // The abort settled the run, and the session with it. The next start
        // finds it running, which is how it knows the run was cut off by a
        // restart — and says so to the chat, and to the person on a channel.
        if (running) updateSession(id, { status: "running" });
      }),
    );
    await Promise.all([...this.live.keys()].map((id) => this.stop(id)));
  }
}

/**
 * A compaction failure, in words the chat can use.
 *
 * pi's own sentence is aimed at its TUI and names numbers the portal shows
 * nowhere: the one that repeats every turn is "generation hit the token cap and
 * the summary is incomplete", which is the model using all the room it has for
 * one answer and stopping in the middle of the summary. Said as what happened to
 * the chat, since that is what the reader has to act on.
 */
function compactionFailureText(message: unknown): string {
  const raw = String(message ?? "")
    .replace(/^Auto-compaction failed:\s*/i, "")
    .replace(/\s*Compaction stopped:.*$/i, "")
    .trim();
  if (/hit the token cap/i.test(raw)) {
    return "the summary did not fit in what the model can write in one answer, so nothing was compacted.";
  }
  const text = plainFailure(raw || "the model did not produce a summary");
  return text.endsWith(".") ? text : `${text}.`;
}

/**
 * How much an assistant message wrote, and whether any of it was an answer.
 *
 * `output` is the model's own token count for the message — thinking included, so a
 * message of nothing but thinking has a count and says nothing. `wrote` is whether the
 * message contains an answer the person sees (text) or work it asked for (a tool call):
 * pi's own tool-call parts are how a turn does things, and a message that carries one is
 * an answer in progress. `askedAsText` is the other shape of the same thing: the model
 * wrote `<tool_call>…</function>` markup into its answer, which pi reads as
 * prose, so nothing ran and the run ended on it. `errorMessage` is what an errored
 * message says, empty when the message is not an error.
 */
function answerShape(message: any): CutOffAnswer {
  const parts: any[] = Array.isArray(message?.content) ? message.content : [];
  const texts = parts.filter((part: any) => part?.type === "text").map((part: any) => String(part.text ?? ""));
  const called = parts.some((part: any) => part?.type === "toolCall");
  const output = Number(message?.usage?.output);
  return {
    output: Number.isFinite(output) && output > 0 ? output : 0,
    wrote: texts.some((text: string) => text.trim()) || called,
    askedAsText: !called && texts.some(toolCallWrittenAsText),
    errorMessage: String(message?.errorMessage ?? ""),
  };
}

/**
 * What the last answer of a run was: how much the model wrote in it, whether any of
 * it reached the chat, whether what reached it was markup asking for a tool call, and
 * what an error said. Together they tell a run that ended with its work in hand — out
 * of output, out of nothing to say, markup nobody ran, or nothing there to answer —
 * from a run that ended because the work was done. See `agent_settled`.
 */
type CutOffAnswer = { output: number; wrote: boolean; askedAsText: boolean; errorMessage: string };

/** A token count as the chat says it: 16384 is "16,384", which reads as a size. */
function tokensOf(tokens: number): string {
  return String(Math.round(tokens)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Thrown by prompt() when only one session may be active at a time and another
 * already is. The request is not refused — it is held in the queue and sent the
 * moment the active one stops. Sent so the API can answer "queued" instead of
 * failing, rather than hanging the request open until the other run ends.
 */
export class PromptQueuedForSingleActive extends Error {
  constructor() {
    super("Only one session can be active at a time; this message is waiting its turn.");
    this.name = "PromptQueuedForSingleActive";
  }
}

export const sessions = new SessionManager();
setChatBridge({
  tell: (chatId, extension, data) => sessions.tellExtension(chatId, extension, data),
  create: (options, creator) => sessions.createChild(options, creator),
  start: (options, creator) => sessions.startChat(options, creator),
  lastAnswer: (chatId) => sessions.lastAnswer(chatId),
  run: (chatId, message, options) => sessions.runChild(chatId, message, options),
  abort: (chatId) => sessions.abort(chatId),
  remove: (chatId) => sessions.deleteChat(chatId),
  offers: (chatId, tool) => sessions.toolOffered(chatId, tool),
  reload: () => sessions.reloadIdle(),
  model: (chatId) => sessions.currentModel(chatId),
});
export { SESSION_ROOT, IMAGE_ROOT };
