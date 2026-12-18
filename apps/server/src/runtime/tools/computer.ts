import * as Effect from "effect/Effect";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import {
  EXEC_MAX_TIMEOUT_MS,
  EXEC_OUTPUT_LIMIT_BYTES,
  HOST_API,
  HOST_BINDING_ORIGIN,
  READ_LIMIT_BYTES,
  WRITE_LIMIT_BYTES,
  type ComputerSettings,
  type ExecResult,
  type ListRequest,
  type ListResult,
  type ReadRequest,
  type ReadResult,
  type ResolveResult,
  type WriteRequest,
  type WriteResult,
} from "@kiko/protocol/host";
import { base64ToBytes, bytesToBase64 } from "../../lib/crypto.js";
import { createArtifacts } from "../HostActions.js";
import { errText, okJson, okText, OwnerAnswer, runEffect, type KikoToolsDeps } from "./helpers.js";

/** Keeps an approval question readable; the full command or path is in the tool call the owner sees. */
const shown = (text: string, max = 3000): string => {
  if (text.length <= max) return text;
  const head = Math.min(1500, max);
  const tail = max - head >= 1400 ? 1400 : 0;
  const omitted = text.length - head - tail;
  const marker = `\n… ${omitted} more characters …`;
  return tail > 0
    ? `${text.slice(0, head)}${marker}\n${text.slice(text.length - tail)}`
    : `${text.slice(0, head)}${marker}`;
};

const PATH_CHANGED_MESSAGE = "The path changed while this was waiting. Try again.";
const BACKGROUND_CHANGE_REFUSED =
  "Background work cannot change this computer. The owner can allow it in Settings, under This computer, or do this in a conversation.";
const BACKGROUND_READ_REFUSED =
  "Background work cannot read outside the working folder. The owner can allow it in Settings, under This computer, or do this in a conversation.";

/** The agent harness bounds a tool's text past 50 KB or 2,000 lines and keeps the start. */
const TOOL_OUTPUT_MAX_BYTES = 50 * 1024;
const STREAM_HEAD_BYTES = 4 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });

const byteLengthOf = (text: string): number => utf8Encoder.encode(text).byteLength;

function takeHeadBytes(text: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return utf8Decoder.decode(bytes.subarray(0, end));
}

function takeTailBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = utf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  let start = bytes.byteLength - maxBytes;
  while (start < bytes.byteLength && (bytes[start]! & 0xc0) === 0x80) start++;
  return utf8Decoder.decode(bytes.subarray(start));
}

interface StreamPlan {
  readonly text: string;
  readonly head: string;
  readonly totalBytes: number;
  readonly trim: boolean;
  readonly reserveMarker: string;
  tailBytes: number;
}

function formatRunOutput(
  meta: readonly string[],
  stderrMeta: readonly string[],
  stdout: string,
  stderr: string,
): string {
  const plain = [...meta, "stdout:", stdout, ...stderrMeta, "stderr:", stderr].join("\n");
  if (byteLengthOf(plain) <= TOOL_OUTPUT_MAX_BYTES) return plain;
  const plans: StreamPlan[] = [stdout, stderr].map((text) => {
    const totalBytes = byteLengthOf(text);
    const trim = totalBytes > STREAM_HEAD_BYTES;
    return {
      text,
      head: trim ? takeHeadBytes(text, STREAM_HEAD_BYTES) : text,
      totalBytes,
      trim,
      reserveMarker: trim ? `… ${totalBytes} bytes not shown …` : "",
      tailBytes: 0,
    };
  });
  const streamText = (plan: StreamPlan, literal: boolean): string => {
    if (!plan.trim) return literal ? plan.text : plan.head;
    const reserve = literal ? "" : "\n";
    const tail = literal ? (plan.tailBytes > 0 ? takeTailBytes(plan.text, plan.tailBytes) : "") : "";
    const marker = literal
      ? `… ${plan.totalBytes - byteLengthOf(plan.head) - byteLengthOf(tail)} bytes not shown …`
      : plan.reserveMarker;
    return `${plan.head}\n${marker}${tail ? `\n${tail}` : reserve}`;
  };
  const render = (literal: boolean): string =>
    [
      ...meta,
      "stdout:",
      streamText(plans[0]!, literal),
      ...stderrMeta,
      "stderr:",
      streamText(plans[1]!, literal),
    ].join("\n");
  const worstBase = byteLengthOf(render(false));
  const remaining = Math.max(0, TOOL_OUTPUT_MAX_BYTES - worstBase);
  const needs = plans.map((plan) =>
    plan.trim ? plan.totalBytes - byteLengthOf(plan.head) : 0,
  );
  const trimmed = [0, 1].filter((index) => plans[index]!.trim);
  const budgets = [0, 0];
  if (trimmed.length === 1) {
    const index = trimmed[0]!;
    budgets[index] = Math.min(needs[index]!, remaining);
  } else if (trimmed.length === 2) {
    budgets[0] = Math.min(needs[0]!, Math.floor(remaining / 2));
    budgets[1] = Math.min(needs[1]!, remaining - budgets[0]!);
    let left = remaining - budgets[0]! - budgets[1]!;
    const add0 = Math.min(needs[0]! - budgets[0]!, left);
    budgets[0] = budgets[0]! + add0;
    left -= add0;
    const add1 = Math.min(needs[1]! - budgets[1]!, left);
    budgets[1] = budgets[1]! + add1;
  }
  const finalPlans = plans.map((plan, index) => {
    const tailBytes = budgets[index]!;
    if (plan.trim && tailBytes >= needs[index]!) {
      return { ...plan, trim: false, head: plan.text, tailBytes: 0 };
    }
    return { ...plan, tailBytes };
  });
  plans.splice(0, plans.length, ...finalPlans);
  return render(true);
}

/**
 * Whether a path stays inside the workspace folder and the note to add when the resolved path differs from what
 * the model wrote.
 */
const redirectNote = (written: string | undefined, resolvedPath: string): string => {
  const trimmed = written?.trim();
  if (!trimmed || trimmed === resolvedPath) return "";
  return `\n"${trimmed}" leads there.`;
};

const RunParams = obj({
  command: str({ minLength: 1 }),
  cwd: opt(str()),
  timeoutSeconds: opt(num({ minimum: 1, maximum: EXEC_MAX_TIMEOUT_MS / 1000 })),
});
const ReadParams = obj({
  path: str({ minLength: 1 }),
  offset: opt(num({ minimum: 0 })),
  length: opt(num({ minimum: 0, maximum: READ_LIMIT_BYTES })),
});
const WriteParams = obj({
  path: str({ minLength: 1 }),
  content: str(),
  append: opt(bool()),
});
const ListParams = obj({
  path: opt(str()),
});
const SaveToKikoParams = obj({
  path: str({ minLength: 1 }),
  name: opt(str({ minLength: 1 })),
});
const SaveFromKikoParams = obj({
  file: str({ minLength: 1 }),
  path: str({ minLength: 1 }),
});

type HostCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string; readonly error?: string };

async function callHost<T>(selfhost: Fetcher, path: string, body?: unknown): Promise<HostCallResult<T>> {
  let response: Response;
  try {
    response = await selfhost.fetch(
      `${HOST_BINDING_ORIGIN}${path}`,
      body === undefined
        ? { method: "GET" }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
  } catch {
    return { ok: false, message: "The computer did not answer." };
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return { ok: false, message: "The computer did not answer." };
  }
  if (parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === true) {
    return { ok: true, value: parsed as T };
  }
  const failure = parsed as { ok?: unknown; error?: unknown; message?: unknown } | null;
  if (failure && typeof failure === "object" && failure.ok === false) {
    return {
      ok: false,
      message:
        typeof failure.message === "string" && failure.message.trim()
          ? failure.message
          : "The computer refused the request.",
      ...(typeof failure.error === "string" ? { error: failure.error } : {}),
    };
  }
  return { ok: false, message: "The computer did not answer." };
}

const resolvePath = (
  selfhost: Fetcher,
  path: string | undefined,
): Promise<HostCallResult<ResolveResult>> =>
  callHost<ResolveResult>(selfhost, HOST_API.resolve, { path });

const failureText = (failure: { readonly message: string; readonly error?: string }): string =>
  failure.error === "path_changed" ? PATH_CHANGED_MESSAGE : failure.message;

const basenameOf = (path: string): string =>
  path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || "file";

function fileIdFromReference(raw: string): string | null {
  const trimmed = raw.trim();
  const mention = /^@file:"?([^/"\s]+)/.exec(trimmed);
  if (mention) return mention[1]!;
  const url = /^\/api(?:\/v1)?\/files\/([^/?#]+)/.exec(trimmed);
  if (url) return decodeURIComponent(url[1]!);
  if (/^[A-Za-z0-9_-]+$/.test(trimmed)) return trimmed;
  return null;
}

export function createComputerTools(deps: KikoToolsDeps, selfhost: Fetcher): ToolRegistration[] {
  const loadSettings = async (): Promise<HostCallResult<ComputerSettings>> =>
    callHost<ComputerSettings>(selfhost, HOST_API.settings);

  return [
    defineTool({
      name: "computer_run",
      description:
        "Run a shell command on the owner's own computer or server (this machine, not a sandbox). Commands run as the owner's user in their shell; relative paths are inside the workspace folder. Prefer non-interactive commands (pass flags like -y or pipe yes) because nothing can answer prompts. Output is truncated past 1 MiB per stream. Destructive commands need care; in ask mode the owner approves each command first.",
      parameters: RunParams,
      async execute(args, api, context) {
        const abortSignal = context.abortSignal;
        if (abortSignal?.aborted) return errText("The command was stopped.");
        const settingsResult = await loadSettings();
        if (!settingsResult.ok) return errText(settingsResult.message);
        const settings = settingsResult.value;
        if (!settings.enabled) return errText("Computer access is off (Settings → This computer)");
        const sessionId = String(api.conversationId);
        const background = deps.isBackgroundSession(sessionId);
        const free = settings.mode === "auto" && (!background || settings.background === true);
        if (!free) {
          if (background) return errText(BACKGROUND_CHANGE_REFUSED);
          const state = await api.readSignal(OwnerAnswer, "answer", context);
          if (state?.kind === "value") {
            await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
            if (state.value.answer !== "Approve") return errText("The owner did not allow this.");
          } else {
            const folder = args.cwd?.trim() || settings.workspace;
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : undefined;
            await runEffect(
              deps,
              deps.onAsk(sessionId, api.taskId, {
                kind: "approval",
                question: `Run on your computer:\n${shown(args.command)}`,
                summary: `In ${folder}`,
                method: "computer_run",
                options: ["Approve", "Deny"],
                ...(callId ? { callId } : {}),
              }),
            );
            return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
          }
        }
        if (abortSignal?.aborted) return errText("The command was stopped.");
        const timeoutMs =
          args.timeoutSeconds !== undefined
            ? Math.min(EXEC_MAX_TIMEOUT_MS, Math.max(1, Math.round(args.timeoutSeconds * 1000)))
            : undefined;
        const id = crypto.randomUUID();
        let cancelled = false;
        const onAbort = () => {
          if (cancelled) return;
          cancelled = true;
          void callHost(selfhost, HOST_API.cancel, { id }).catch(() => undefined);
        };
        if (abortSignal !== undefined) abortSignal.addEventListener("abort", onAbort, { once: true });
        let execResult: HostCallResult<ExecResult>;
        try {
          execResult = await callHost<ExecResult>(selfhost, HOST_API.exec, {
            command: args.command,
            ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            id,
          });
        } finally {
          abortSignal?.removeEventListener("abort", onAbort);
        }
        if (!execResult.ok) return errText(execResult.message);
        const exec = execResult.value;
        const meta = [
          `exit_code: ${exec.exitCode === null ? "none" : String(exec.exitCode)}`,
          `signal: ${exec.signal ?? "none"}`,
          `timed_out: ${exec.timedOut ? "true" : "false"}`,
          ...(cancelled && exec.signal !== null
            ? ["stopped: true (the run was cancelled, so the command was stopped)"]
            : []),
          `duration_ms: ${exec.durationMs}`,
          `cwd: ${exec.cwd}`,
          ...(exec.stdoutTruncated
            ? [`stdout_truncated: true (output past ${EXEC_OUTPUT_LIMIT_BYTES} bytes kept its first and last parts)`]
            : []),
        ];
        const stderrMeta = exec.stderrTruncated
          ? [`stderr_truncated: true (output past ${EXEC_OUTPUT_LIMIT_BYTES} bytes kept its first and last parts)`]
          : [];
        return okText(formatRunOutput(meta, stderrMeta, exec.stdout, exec.stderr));
      },
    }),
    defineTool({
      name: "computer_read_file",
      description:
        "Read a file on the owner's own computer or server. Paths may be relative to the workspace folder. Returns the content and encoding (utf8 or base64), reading at most 5 MiB.",
      parameters: ReadParams,
      async execute(args, api, context) {
        const settingsResult = await loadSettings();
        if (!settingsResult.ok) return errText(settingsResult.message);
        const settings = settingsResult.value;
        if (!settings.enabled) return errText("Computer access is off (Settings → This computer)");
        const resolvedResult = await resolvePath(selfhost, args.path);
        if (!resolvedResult.ok) return errText(resolvedResult.message);
        const resolved = resolvedResult.value;
        const sessionId = String(api.conversationId);
        const background = deps.isBackgroundSession(sessionId);
        const free = settings.mode === "auto" && (!background || settings.background === true);
        if (!free && !resolved.insideWorkspace) {
          if (background) return errText(BACKGROUND_READ_REFUSED);
          const state = await api.readSignal(OwnerAnswer, "answer", context);
          if (state?.kind === "value") {
            await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
            if (state.value.answer !== "Approve") return errText("The owner did not allow this.");
          } else {
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : undefined;
            await runEffect(
              deps,
              deps.onAsk(sessionId, api.taskId, {
                kind: "approval",
                question: `Read on your computer: ${shown(resolved.path)}`,
                summary: `Outside the working folder (${settings.workspace})${redirectNote(args.path, resolved.path)}`,
                method: "computer_read_file",
                options: ["Approve", "Deny"],
                ...(callId ? { callId } : {}),
              }),
            );
            return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
          }
        }
        const request: ReadRequest = {
          path: resolved.path,
          exact: true,
          ...(args.offset !== undefined ? { offset: Math.max(0, Math.trunc(args.offset)) } : {}),
          ...(args.length !== undefined
            ? { length: Math.min(READ_LIMIT_BYTES, Math.max(0, Math.trunc(args.length))) }
            : {}),
        };
        const readResult = await callHost<ReadResult>(selfhost, HOST_API.read, request);
        if (!readResult.ok) return errText(failureText(readResult));
        const read = readResult.value;
        return okText(
          [
            `path: ${read.path}`,
            `size: ${read.size}`,
            `encoding: ${read.encoding}`,
            `truncated: ${read.truncated ? "true (file continues past what was read)" : "false"}`,
            "content:",
            read.content,
          ].join("\n"),
        );
      },
    }),
    defineTool({
      name: "computer_write_file",
      description:
        "Write a text file on the owner's own computer or server (utf8), replacing it unless append is true; missing parent folders are created. Paths may be relative to the workspace folder. In ask mode the owner approves each write first.",
      parameters: WriteParams,
      async execute(args, api, context) {
        const settingsResult = await loadSettings();
        if (!settingsResult.ok) return errText(settingsResult.message);
        const settings = settingsResult.value;
        if (!settings.enabled) return errText("Computer access is off (Settings → This computer)");
        const resolvedResult = await resolvePath(selfhost, args.path);
        if (!resolvedResult.ok) return errText(resolvedResult.message);
        const resolved = resolvedResult.value;
        const size = utf8Encoder.encode(args.content).byteLength;
        const sessionId = String(api.conversationId);
        const background = deps.isBackgroundSession(sessionId);
        const free = settings.mode === "auto" && (!background || settings.background === true);
        if (!free) {
          if (background) return errText(BACKGROUND_CHANGE_REFUSED);
          const state = await api.readSignal(OwnerAnswer, "answer", context);
          if (state?.kind === "value") {
            await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
            if (state.value.answer !== "Approve") return errText("The owner did not allow this.");
          } else {
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : undefined;
            const contentNote = args.content.length > 0 ? `\n${shown(args.content, 300)}` : "";
            await runEffect(
              deps,
              deps.onAsk(sessionId, api.taskId, {
                kind: "approval",
                question: `${args.append ? "Add to" : "Write"} ${shown(resolved.path)} on your computer`,
                summary: `${size} bytes${args.append ? ", added to the end" : ""}${contentNote}${redirectNote(args.path, resolved.path)}`,
                method: "computer_write_file",
                options: ["Approve", "Deny"],
                ...(callId ? { callId } : {}),
              }),
            );
            return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
          }
        }
        const request: WriteRequest = {
          path: resolved.path,
          content: args.content,
          encoding: "utf8",
          exact: true,
          ...(args.append ? { append: true } : {}),
        };
        const writeResult = await callHost<WriteResult>(selfhost, HOST_API.write, request);
        if (!writeResult.ok) return errText(failureText(writeResult));
        const write = writeResult.value;
        return okText(
          `path: ${write.path}\nsize: ${write.size} bytes\nappended: ${args.append ? "true" : "false"}`,
        );
      },
    }),
    defineTool({
      name: "computer_list_files",
      description:
        "List a folder on the owner's own computer or server (default: the workspace folder). Returns one line per entry with its type, size and modification time.",
      parameters: ListParams,
      async execute(args, api, context) {
        const settingsResult = await loadSettings();
        if (!settingsResult.ok) return errText(settingsResult.message);
        const settings = settingsResult.value;
        if (!settings.enabled) return errText("Computer access is off (Settings → This computer)");
        const resolvedResult = await resolvePath(selfhost, args.path);
        if (!resolvedResult.ok) return errText(resolvedResult.message);
        const resolved = resolvedResult.value;
        const sessionId = String(api.conversationId);
        const background = deps.isBackgroundSession(sessionId);
        const free = settings.mode === "auto" && (!background || settings.background === true);
        if (!free && !resolved.insideWorkspace) {
          if (background) return errText(BACKGROUND_READ_REFUSED);
          const state = await api.readSignal(OwnerAnswer, "answer", context);
          if (state?.kind === "value") {
            await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
            if (state.value.answer !== "Approve") return errText("The owner did not allow this.");
          } else {
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : undefined;
            await runEffect(
              deps,
              deps.onAsk(sessionId, api.taskId, {
                kind: "approval",
                question: `List on your computer: ${shown(resolved.path)}`,
                summary: `Outside the working folder (${settings.workspace})${redirectNote(args.path, resolved.path)}`,
                method: "computer_list_files",
                options: ["Approve", "Deny"],
                ...(callId ? { callId } : {}),
              }),
            );
            return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
          }
        }
        const listRequest: ListRequest = { path: resolved.path, exact: true };
        const listResult = await callHost<ListResult>(selfhost, HOST_API.list, listRequest);
        if (!listResult.ok) return errText(failureText(listResult));
        const list = listResult.value;
        const lines = [`path: ${list.path}`, `entries: ${list.entries.length}`];
        for (const entry of list.entries) {
          const modified = Number.isFinite(entry.modifiedAt) ? new Date(entry.modifiedAt).toISOString() : String(entry.modifiedAt);
          lines.push(`${entry.name}\t${entry.type}\t${entry.size}\t${modified}`);
        }
        if (list.truncated) lines.push("truncated: true (more entries exist)");
        return okText(lines.join("\n"));
      },
    }),
    defineTool({
      name: "computer_save_to_kiko",
      description:
        "Copy a file from the owner's own computer or server into Kiko Files and return its @file reference for preview/download. Reads at most 5 MiB.",
      parameters: SaveToKikoParams,
      async execute(args, api, context) {
        const settingsResult = await loadSettings();
        if (!settingsResult.ok) return errText(settingsResult.message);
        const settings = settingsResult.value;
        if (!settings.enabled) return errText("Computer access is off (Settings → This computer)");
        const resolvedResult = await resolvePath(selfhost, args.path);
        if (!resolvedResult.ok) return errText(resolvedResult.message);
        const resolved = resolvedResult.value;
        const sessionId = String(api.conversationId);
        const background = deps.isBackgroundSession(sessionId);
        const free = settings.mode === "auto" && (!background || settings.background === true);
        if (!free && !resolved.insideWorkspace) {
          if (background) return errText(BACKGROUND_READ_REFUSED);
          const state = await api.readSignal(OwnerAnswer, "answer", context);
          if (state?.kind === "value") {
            await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
            if (state.value.answer !== "Approve") return errText("The owner did not allow this.");
          } else {
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : undefined;
            await runEffect(
              deps,
              deps.onAsk(sessionId, api.taskId, {
                kind: "approval",
                question: `Copy to Kiko files: ${shown(resolved.path)}`,
                summary: `Outside the working folder (${settings.workspace})${redirectNote(args.path, resolved.path)}`,
                method: "computer_save_to_kiko",
                options: ["Approve", "Deny"],
                ...(callId ? { callId } : {}),
              }),
            );
            return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
          }
        }
        const readResult = await callHost<ReadResult>(selfhost, HOST_API.read, {
          path: resolved.path,
          exact: true,
        });
        if (!readResult.ok) return errText(failureText(readResult));
        const read = readResult.value;
        if (read.truncated || read.size > READ_LIMIT_BYTES) {
          return errText(`File is larger than the ${READ_LIMIT_BYTES} byte limit.`);
        }
        const bytes =
          read.encoding === "utf8" ? utf8Encoder.encode(read.content) : base64ToBytes(read.content);
        const name = args.name?.trim() || basenameOf(args.path);
        const created = await runEffect(
          deps,
          Effect.result(createArtifacts([{ name, base64: bytesToBase64(bytes) }], { sourceSessionId: String(api.conversationId) })),
        );
        if (created._tag === "Failure") return errText(created.failure.message);
        return okJson(created.success[0]!);
      },
    }),
    defineTool({
      name: "computer_save_from_kiko",
      description:
        "Write a Kiko file (given by its @file reference or file id) to a path on the owner's own computer or server, up to 25 MiB. Paths may be relative to the workspace folder. In ask mode the owner approves each write first.",
      parameters: SaveFromKikoParams,
      async execute(args, api, context) {
        const settingsResult = await loadSettings();
        if (!settingsResult.ok) return errText(settingsResult.message);
        const settings = settingsResult.value;
        if (!settings.enabled) return errText("Computer access is off (Settings → This computer)");
        const resolvedResult = await resolvePath(selfhost, args.path);
        if (!resolvedResult.ok) return errText(resolvedResult.message);
        const resolved = resolvedResult.value;
        const sessionId = String(api.conversationId);
        const background = deps.isBackgroundSession(sessionId);
        const free = settings.mode === "auto" && (!background || settings.background === true);
        if (!free && background) return errText(BACKGROUND_CHANGE_REFUSED);
        const fileId = fileIdFromReference(args.file);
        if (!fileId) return errText(`Unknown Kiko file reference: ${args.file}`);
        const found = await runEffect(deps, deps.files.get(fileId));
        if (!found) return errText(`Kiko file not found: ${fileId}`);
        const size = found.bytes.byteLength;
        if (size > WRITE_LIMIT_BYTES) {
          return errText(`File is larger than the ${WRITE_LIMIT_BYTES} byte limit.`);
        }
        if (!free) {
          const state = await api.readSignal(OwnerAnswer, "answer", context);
          if (state?.kind === "value") {
            await runEffect(deps, deps.onAsk(sessionId, api.taskId, null));
            if (state.value.answer !== "Approve") return errText("The owner did not allow this.");
          } else {
            const callId =
              typeof (api as { callId?: unknown }).callId === "string"
                ? (api as { callId: string }).callId
                : undefined;
            await runEffect(
              deps,
              deps.onAsk(sessionId, api.taskId, {
                kind: "approval",
                question: `Write ${shown(resolved.path)} on your computer`,
                summary: `${size} bytes, from the Kiko file ${found.meta.name}${redirectNote(args.path, resolved.path)}`,
                method: "computer_save_from_kiko",
                options: ["Approve", "Deny"],
                ...(callId ? { callId } : {}),
              }),
            );
            return { kind: "sleep", signals: [OwnerAnswer.key("answer")] };
          }
        }
        const writeResult = await callHost<WriteResult>(selfhost, HOST_API.write, {
          path: resolved.path,
          content: bytesToBase64(found.bytes),
          encoding: "base64",
          exact: true,
        });
        if (!writeResult.ok) return errText(failureText(writeResult));
        const write = writeResult.value;
        return okText(`path: ${write.path}\nsize: ${write.size} bytes`);
      },
    }),
  ];
}
