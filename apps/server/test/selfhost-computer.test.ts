import { env, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { compile, type JsonSchema } from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { kikoToolsDeps, type KikoContext } from "../src/do/context.js";
import type { TockDO } from "../src/do/index.js";
import worker from "../src/index.js";
import { bytesToBase64 } from "../src/lib/crypto.js";
import { createComputerTools } from "../src/runtime/tools/computer.js";
import { OwnerAnswer } from "../src/runtime/tools/helpers.js";
import { createKikoExtension, type KikoToolsDeps, type OwnerAsk } from "../src/runtime/tools/index.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import type { ComputerSettings } from "@kiko/protocol/host";

const testEnv = env as unknown as Env;

type HostCall = { readonly path: string; readonly method: string; readonly body: unknown };

function normalizeTestPath(path: string): string {
  const parts: string[] = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") parts.pop();
    else parts.push(segment);
  }
  return `/${parts.join("/")}`;
}

function defaultResolve(body: unknown) {
  const raw = (body as { path?: string } | undefined)?.path;
  if (raw === undefined || raw === "" || raw === ".") {
    return { path: "/work", insideWorkspace: true, exists: true };
  }
  if (raw.startsWith("~")) {
    const path = normalizeTestPath(`/home/alice${raw.slice(1)}`);
    return { path, insideWorkspace: false, exists: true };
  }
  const path = normalizeTestPath(raw.startsWith("/") ? raw : `/work/${raw}`);
  return {
    path,
    insideWorkspace: path === "/work" || path.startsWith("/work/"),
    exists: true,
  };
}

function fakeHost(
  routes: Record<string, (body: unknown) => unknown | Response | Promise<unknown | Response>>,
) {
  const calls: HostCall[] = [];
  const fetcher = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = new URL(url).pathname;
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const body = rawBody ? (JSON.parse(rawBody) as unknown) : undefined;
      calls.push({ path, method: init?.method ?? "GET", body });
      const handler = path === "/resolve" ? (routes[path] ?? defaultResolve) : routes[path];
      if (!handler) {
        return Response.json({ ok: false, error: "not_found", message: `no route ${path}` }, { status: 404 });
      }
      const result = await handler(body);
      if (result instanceof Response) return result;
      return Response.json({ ok: true, ...(result as object) });
    },
  } as unknown as Fetcher;
  return { fetcher, calls };
}

const settingsRoute =
  (settings: Partial<ComputerSettings>) =>
  () => ({ enabled: true, mode: "auto", workspace: "/work", ...settings });

const execResult = (overrides: Record<string, unknown> = {}) => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
  durationMs: 1,
  cwd: "/work",
  ...overrides,
});

const readResult = (overrides: Record<string, unknown> = {}) => ({
  path: "/work/file.txt",
  size: 0,
  encoding: "utf8",
  content: "",
  truncated: false,
  ...overrides,
});

const listResult = (overrides: Record<string, unknown> = {}) => ({
  path: "/work",
  entries: [],
  truncated: false,
  ...overrides,
});

const writeResult = (overrides: Record<string, unknown> = {}) => ({
  path: "/work/file.txt",
  size: 0,
  ...overrides,
});

function resultText(res: unknown): string {
  const output = (res as { output?: Array<{ type: string; text?: string }> }).output;
  return output?.[0]?.text ?? "";
}

async function callComputerTool(
  tools: ReturnType<typeof createComputerTools>,
  name: string,
  args: Record<string, unknown>,
  api?: Record<string, unknown>,
  context: unknown = BACKGROUND_CONTEXT,
) {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`missing_tool:${name}`);
  const validator = compile(tool.parameters as JsonSchema);
  const parsed = validator.validate(args);
  if (!parsed.ok) throw new Error(`schema_rejected:${name}:${JSON.stringify(parsed.errors)}`);
  const executeApi = api ?? { conversationId: "conv-computer", taskId: 1, readSignal: async () => undefined };
  return tool.execute(parsed.value, executeApi as never, context as never);
}

async function withComputer(
  owner: string,
  run: (ctx: { deps: KikoToolsDeps; state: { ask: OwnerAsk | null; background: boolean } }) => Promise<void>,
) {
  const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;
  await runInDurableObject(stub, async (instance) => {
    const kikoCtx = (instance as unknown as { kikoCtx: KikoContext }).kikoCtx;
    const state = { ask: null as OwnerAsk | null, background: false };
    const deps: KikoToolsDeps = {
      ...kikoToolsDeps(kikoCtx),
      onAsk: (_sid, _tid, ask) =>
        Effect.sync(() => {
          state.ask = ask;
        }),
      isBackgroundSession: () => state.background,
    };
    await run({ deps, state });
  });
}

describe("self-hosted host route (/api/host/*)", () => {
  const key = "selfhost-route-key";
  const baseEnv = env as unknown as Env;
  const authedEnv = (selfhost?: Fetcher): Env =>
    ({
      ...baseEnv,
      DEV_ALLOW_ANON: "0",
      KIKO_ACCESS_KEY: key,
      EMAIL_OWNER: "selfhost-route@test",
      ACCESS_TEAM_DOMAIN: "",
      ACCESS_AUD: "",
      SELFHOST: selfhost,
    }) as Env;
  const auth = { authorization: `Bearer ${key}` };
  const call = (path: string, init: RequestInit | undefined, target: Env) =>
    worker.fetch(new Request(`https://kiko.local${path}`, init), target);

  it("requires owner auth before forwarding", async () => {
    const { fetcher, calls } = fakeHost({ "/info": () => ({ platform: "darwin" }) });
    const res = await call("/api/v1/host/info", undefined, authedEnv(fetcher));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      ok: false,
      error: "unauthorized",
      reason: "invalid_access_key",
    });
    expect(calls).toHaveLength(0);
  });

  it("answers 404 no_host when the SELFHOST binding is absent", async () => {
    const res = await call("/api/v1/host/info", { headers: auth }, authedEnv(undefined));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: false,
      error: "no_host",
      message: "This server does not run on a computer Kiko can use.",
    });
  });

  it("forwards method, content-type, body, path and search to the binding", async () => {
    const seen: Array<{ url: string; method: string; contentType: string | null; body: string }> = [];
    const fetcher = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const headers = new Headers(init?.headers);
        const body =
          init?.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : typeof init?.body === "string"
              ? init.body
              : "";
        seen.push({ url, method: init?.method ?? "GET", contentType: headers.get("content-type"), body });
        return Response.json(
          url.includes("/info")
            ? { ok: true, platform: "linux" }
            : { ok: true, path: "/work/a.txt", size: 2 },
          { headers: { "content-type": "application/json" } },
        );
      },
    } as unknown as Fetcher;
    const target = authedEnv(fetcher);
    const payload = JSON.stringify({ path: "a.txt", content: "hi" });
    const res = await call(
      "/api/v1/host/write?dry=1",
      { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: payload },
      target,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, path: "/work/a.txt", size: 2 });
    expect(seen[0]).toEqual({
      url: "http://kiko-host/write?dry=1",
      method: "POST",
      contentType: "application/json",
      body: payload,
    });

    const info = await call("/api/v1/host/info?verbose=1", { headers: auth }, target);
    expect(info.status).toBe(200);
    expect(await info.json()).toEqual({ ok: true, platform: "linux" });
    expect(seen[1]).toEqual({
      url: "http://kiko-host/info?verbose=1",
      method: "GET",
      contentType: null,
      body: "",
    });
  });

  it("answers 413 too_large for a body over 40 MiB", async () => {
    const { fetcher, calls } = fakeHost({ "/write": () => ({ ok: true }) });
    const res = await call(
      "/api/v1/host/write",
      {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: new Uint8Array(40 * 1024 * 1024 + 1),
      },
      authedEnv(fetcher),
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toMatchObject({ ok: false, error: "too_large" });
    expect(calls).toHaveLength(0);
  });

  it("answers 502 failed when the binding fetch throws", async () => {
    const fetcher = {
      fetch: async () => {
        throw new Error("boom");
      },
    } as unknown as Fetcher;
    const res = await call("/api/v1/host/info", { headers: auth }, authedEnv(fetcher));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      ok: false,
      error: "failed",
      message: "The computer did not answer.",
    });
  });
});

describe("computer_* tools", () => {
  it("runs commands in auto mode without asking", async () => {
    await withComputer("computer-auto@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto" }),
        "/exec": () => execResult({ stdout: "hello\n", stderr: "warn\n", durationMs: 42, cwd: "/work/sub" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const res = await callComputerTool(tools, "computer_run", {
        command: "echo hello",
        cwd: "sub",
        timeoutSeconds: 5,
      });
      const text = resultText(res);
      expect(text).toContain("exit_code: 0");
      expect(text).toContain("duration_ms: 42");
      expect(text).toContain("cwd: /work/sub");
      expect(text).toContain("hello");
      expect(text).toContain("warn");
      expect((res as { isError?: boolean }).isError).toBeUndefined();
      expect(state.ask).toBeNull();
      const execBody = calls.find((c) => c.path === "/exec")?.body as Record<string, unknown>;
      expect(execBody).toMatchObject({
        command: "echo hello",
        cwd: "sub",
        timeoutMs: 5000,
      });
      expect(typeof execBody.id).toBe("string");
      expect((execBody.id as string).length).toBeGreaterThan(0);
    });
  });

  it("posts a cancel with the same id when the tool context aborts mid-run", async () => {
    await withComputer("computer-cancel@test", async ({ deps }) => {
      let resolveExec: ((value: unknown) => void) | undefined;
      let execBody: { id?: string } | undefined;
      let markStarted!: () => void;
      const execStarted = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto" }),
        "/exec": (body) => {
          execBody = body as { id?: string };
          markStarted();
          return new Promise((resolve) => {
            resolveExec = resolve;
          });
        },
        "/exec/cancel": () => {
          resolveExec?.(execResult({ exitCode: null, signal: "SIGTERM" }));
          return { cancelled: true };
        },
      });
      const tools = createComputerTools(deps, fetcher);
      const controller = new AbortController();
      const pending = callComputerTool(
        tools,
        "computer_run",
        { command: "sleep 30" },
        undefined,
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      );
      await execStarted;
      const id = execBody?.id;
      expect(typeof id).toBe("string");
      expect(id!.length).toBeGreaterThan(0);

      controller.abort();
      const res = await pending;
      const text = resultText(res);
      expect(text).toContain("exit_code: none");
      expect(text).toContain("signal: SIGTERM");
      expect(text).toContain("stopped");
      const cancels = calls.filter((c) => c.path === "/exec/cancel");
      expect(cancels).toHaveLength(1);
      expect(cancels[0]?.body).toEqual({ id });
    });
  });

  it("does not start a command when the tool context is already aborted", async () => {
    await withComputer("computer-preaborted@test", async ({ deps }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto" }),
        "/exec": () => execResult(),
      });
      const tools = createComputerTools(deps, fetcher);
      const controller = new AbortController();
      controller.abort();
      const res = await callComputerTool(
        tools,
        "computer_run",
        { command: "touch never" },
        undefined,
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
      );
      expect(resultText(res)).toBe("The command was stopped.");
      expect((res as { isError?: boolean }).isError).toBe(true);
      expect(calls.some((c) => c.path === "/exec")).toBe(false);
    });
  });

  it("asks in ask mode, resumes with Approve, and declines anything else", async () => {
    await withComputer("computer-ask@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask" }),
        "/exec": () => execResult({ stdout: "removed\n" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_run",
        { command: "rm -rf build", cwd: "project" },
        { conversationId: "conv-ask", taskId: 1, readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask).toMatchObject({ kind: "approval", options: ["Approve", "Deny"] });
      expect(state.ask?.question).toContain("rm -rf build");
      expect(state.ask?.summary).toContain("project");
      expect(calls.some((c) => c.path === "/exec")).toBe(false);

      state.ask = null;
      const allowed = await callComputerTool(
        tools,
        "computer_run",
        { command: "rm -rf build", cwd: "project" },
        {
          conversationId: "conv-ask",
          taskId: 1,
          readSignal: async () => ({ kind: "value", value: { answer: "Approve" } }),
        },
      );
      expect(resultText(allowed)).toContain("removed");
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/exec")).toHaveLength(1);

      state.ask = null;
      const denied = await callComputerTool(
        tools,
        "computer_run",
        { command: "rm -rf build", cwd: "project" },
        {
          conversationId: "conv-ask",
          taskId: 1,
          readSignal: async () => ({ kind: "value", value: { answer: "Deny" } }),
        },
      );
      expect(resultText(denied)).toBe("The owner did not allow this.");
      expect((denied as { isError?: boolean }).isError).toBe(true);
      expect(calls.filter((c) => c.path === "/exec")).toHaveLength(1);
      expect(state.ask).toBeNull();
    });
  });

  it("refuses background ask-mode commands without asking", async () => {
    await withComputer("computer-bg@test", async ({ deps, state }) => {
      state.background = true;
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask" }),
        "/exec": () => execResult(),
      });
      const tools = createComputerTools(deps, fetcher);
      const res = await callComputerTool(tools, "computer_run", { command: "ls" });
      expect(resultText(res)).toBe(
        "Background work cannot change this computer. The owner can allow it in Settings, under This computer, or do this in a conversation.",
      );
      expect((res as { isError?: boolean }).isError).toBe(true);
      expect(state.ask).toBeNull();
      expect(calls.some((c) => c.path === "/exec")).toBe(false);
    });
  });

  it("refuses every tool when computer access is disabled", async () => {
    await withComputer("computer-disabled@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ enabled: false, mode: "auto" }),
        "/exec": () => execResult(),
        "/read": () => readResult(),
      });
      const tools = createComputerTools(deps, fetcher);
      const run = await callComputerTool(tools, "computer_run", { command: "ls" });
      expect(resultText(run)).toBe("Computer access is off (Settings → This computer)");
      expect((run as { isError?: boolean }).isError).toBe(true);
      const read = await callComputerTool(tools, "computer_read_file", { path: "a.txt" });
      expect(resultText(read)).toBe("Computer access is off (Settings → This computer)");
      expect((read as { isError?: boolean }).isError).toBe(true);
      expect(calls.some((c) => c.path === "/exec" || c.path === "/read")).toBe(false);
      expect(state.ask).toBeNull();
    });
  });

  it("reads and lists without asking even in ask mode", async () => {
    await withComputer("computer-read@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask" }),
        "/read": () =>
          readResult({ path: "/work/notes.txt", size: 11, encoding: "utf8", content: "hello world" }),
        "/list": () =>
          listResult({
            path: "/work",
            entries: [
              { name: "a.txt", type: "file", size: 3, modifiedAt: 1700000000000 },
              { name: "sub", type: "directory", size: 0, modifiedAt: 1700000001000 },
            ],
          }),
      });
      const tools = createComputerTools(deps, fetcher);
      const neverAsk = {
        conversationId: "conv-read",
        taskId: 2,
        readSignal: async () => {
          throw new Error("must not ask");
        },
      };
      const read = await callComputerTool(
        tools,
        "computer_read_file",
        { path: "notes.txt", offset: 0, length: 11 },
        neverAsk,
      );
      expect(resultText(read)).toContain("encoding: utf8");
      expect(resultText(read)).toContain("hello world");
      expect(calls.find((c) => c.path === "/read")?.body).toEqual({
        path: "/work/notes.txt",
        exact: true,
        offset: 0,
        length: 11,
      });

      const list = await callComputerTool(tools, "computer_list_files", {}, neverAsk);
      const text = resultText(list);
      expect(text).toContain("a.txt\tfile\t3\t");
      expect(text).toContain("sub\tdirectory\t0\t");
      expect(state.ask).toBeNull();
    });
  });

  it("skips approval for paths inside the workspace in ask mode", async () => {
    await withComputer("computer-inside-ask@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask", workspace: "/work" }),
        "/read": () => readResult({ path: "/work/notes.txt", size: 2, content: "hi" }),
        "/list": () => listResult({ path: "/work/sub", entries: [] }),
      });
      const tools = createComputerTools(deps, fetcher);
      const neverAsk = {
        conversationId: "conv-inside-ask",
        taskId: 3,
        readSignal: async () => {
          throw new Error("must not ask");
        },
      };
      const read = await callComputerTool(tools, "computer_read_file", { path: "/work/notes.txt" }, neverAsk);
      expect(resultText(read)).toContain("hi");
      const list = await callComputerTool(tools, "computer_list_files", { path: "/work/sub" }, neverAsk);
      expect(resultText(list)).toContain("path: /work/sub");
      const copied = await callComputerTool(tools, "computer_save_to_kiko", { path: "/work/notes.txt" }, neverAsk);
      expect((JSON.parse(resultText(copied)) as { name: string }).name).toBe("notes.txt");
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/read")).toHaveLength(2);
      expect(calls.filter((c) => c.path === "/list")).toHaveLength(1);
    });
  });

  it("asks before reading outside the workspace in ask mode", async () => {
    await withComputer("computer-outside-read@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask", workspace: "/work" }),
        "/read": () => readResult({ path: "/etc/passwd", size: 5, encoding: "utf8", content: "root:" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_read_file",
        { path: "/etc/passwd" },
        { conversationId: "conv-outside-read", taskId: 3, callId: "call-1", readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask).toEqual({
        kind: "approval",
        question: "Read on your computer: /etc/passwd",
        summary: "Outside the working folder (/work)",
        method: "computer_read_file",
        options: ["Approve", "Deny"],
        callId: "call-1",
      });
      expect(calls.some((c) => c.path === "/read")).toBe(false);

      state.ask = null;
      const allowed = await callComputerTool(
        tools,
        "computer_read_file",
        { path: "/etc/passwd" },
        {
          conversationId: "conv-outside-read",
          taskId: 3,
          readSignal: async () => ({ kind: "value", value: { answer: "Approve" } }),
        },
      );
      expect(resultText(allowed)).toContain("root:");
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/read")).toHaveLength(1);

      state.ask = null;
      const denied = await callComputerTool(
        tools,
        "computer_read_file",
        { path: "/etc/passwd" },
        {
          conversationId: "conv-outside-read",
          taskId: 3,
          readSignal: async () => ({ kind: "value", value: { answer: "Deny" } }),
        },
      );
      expect(resultText(denied)).toBe("The owner did not allow this.");
      expect((denied as { isError?: boolean }).isError).toBe(true);
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/read")).toHaveLength(1);
    });
  });

  it("asks before listing outside the workspace in ask mode", async () => {
    await withComputer("computer-outside-list@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask", workspace: "/work" }),
        "/list": () =>
          listResult({
            path: "/etc",
            entries: [{ name: "passwd", type: "file", size: 2, modifiedAt: 1700000000000 }],
          }),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_list_files",
        { path: "/etc" },
        { conversationId: "conv-outside-list", taskId: 4, readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask).toEqual({
        kind: "approval",
        question: "List on your computer: /etc",
        summary: "Outside the working folder (/work)",
        method: "computer_list_files",
        options: ["Approve", "Deny"],
      });
      expect(calls.some((c) => c.path === "/list")).toBe(false);

      state.ask = null;
      const allowed = await callComputerTool(
        tools,
        "computer_list_files",
        { path: "/etc" },
        {
          conversationId: "conv-outside-list",
          taskId: 4,
          readSignal: async () => ({ kind: "value", value: { answer: "Approve" } }),
        },
      );
      expect(resultText(allowed)).toContain("passwd\tfile\t2\t");
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/list")).toHaveLength(1);
      expect(calls.find((c) => c.path === "/list")?.body).toEqual({ path: "/etc", exact: true });

      state.ask = null;
      const denied = await callComputerTool(
        tools,
        "computer_list_files",
        { path: "/etc" },
        {
          conversationId: "conv-outside-list",
          taskId: 4,
          readSignal: async () => ({ kind: "value", value: { answer: "Deny" } }),
        },
      );
      expect(resultText(denied)).toBe("The owner did not allow this.");
      expect((denied as { isError?: boolean }).isError).toBe(true);
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/list")).toHaveLength(1);
    });
  });

  it("asks before copying to Kiko files from outside the workspace in ask mode", async () => {
    await withComputer("computer-outside-copy@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask", workspace: "/work" }),
        "/read": () => readResult({ path: "/etc/passwd", size: 5, encoding: "utf8", content: "root:" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_save_to_kiko",
        { path: "/etc/passwd" },
        { conversationId: "conv-outside-copy", taskId: 5, readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask).toEqual({
        kind: "approval",
        question: "Copy to Kiko files: /etc/passwd",
        summary: "Outside the working folder (/work)",
        method: "computer_save_to_kiko",
        options: ["Approve", "Deny"],
      });
      expect(calls.some((c) => c.path === "/read")).toBe(false);

      state.ask = null;
      const allowed = await callComputerTool(
        tools,
        "computer_save_to_kiko",
        { path: "/etc/passwd" },
        {
          conversationId: "conv-outside-copy",
          taskId: 5,
          readSignal: async () => ({ kind: "value", value: { answer: "Approve" } }),
        },
      );
      expect((JSON.parse(resultText(allowed)) as { name: string }).name).toBe("passwd");
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/read")).toHaveLength(1);

      state.ask = null;
      const denied = await callComputerTool(
        tools,
        "computer_save_to_kiko",
        { path: "/etc/passwd" },
        {
          conversationId: "conv-outside-copy",
          taskId: 5,
          readSignal: async () => ({ kind: "value", value: { answer: "Deny" } }),
        },
      );
      expect(resultText(denied)).toBe("The owner did not allow this.");
      expect((denied as { isError?: boolean }).isError).toBe(true);
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/read")).toHaveLength(1);
    });
  });

  it("refuses outside paths in background ask-mode sessions for read, list and copy", async () => {
    await withComputer("computer-outside-bg@test", async ({ deps, state }) => {
      state.background = true;
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask", workspace: "/work" }),
        "/read": () => readResult({ path: "/etc/passwd" }),
        "/list": () => listResult({ path: "/etc" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const expected =
        "Background work cannot read outside the working folder. The owner can allow it in Settings, under This computer, or do this in a conversation.";
      const read = await callComputerTool(tools, "computer_read_file", { path: "/etc/passwd" });
      const list = await callComputerTool(tools, "computer_list_files", { path: "/etc" });
      const copy = await callComputerTool(tools, "computer_save_to_kiko", { path: "/etc/passwd" });
      for (const res of [read, list, copy]) {
        expect(resultText(res)).toBe(expected);
        expect((res as { isError?: boolean }).isError).toBe(true);
      }
      expect(state.ask).toBeNull();
      expect(calls.some((c) => c.path === "/read" || c.path === "/list")).toBe(false);
    });
  });

  it("never asks for outside paths in auto mode", async () => {
    await withComputer("computer-outside-auto@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto", workspace: "/work" }),
        "/read": () => readResult({ path: "/etc/passwd", size: 5, encoding: "utf8", content: "root:" }),
        "/list": () => listResult({ path: "/etc", entries: [] }),
      });
      const tools = createComputerTools(deps, fetcher);
      const neverAsk = {
        conversationId: "conv-outside-auto",
        taskId: 6,
        readSignal: async () => {
          throw new Error("must not ask");
        },
      };
      const read = await callComputerTool(tools, "computer_read_file", { path: "/etc/passwd" }, neverAsk);
      expect(resultText(read)).toContain("root:");
      const list = await callComputerTool(tools, "computer_list_files", { path: "/etc" }, neverAsk);
      expect(resultText(list)).toContain("path: /etc");
      const copy = await callComputerTool(tools, "computer_save_to_kiko", { path: "/etc/passwd" }, neverAsk);
      expect((JSON.parse(resultText(copy)) as { name: string }).name).toBe("passwd");
      expect(state.ask).toBeNull();
      expect(calls.filter((c) => c.path === "/read")).toHaveLength(2);
      expect(calls.filter((c) => c.path === "/list")).toHaveLength(1);
    });
  });

  it("returns protected_path host failures unchanged", async () => {
    await withComputer("computer-protected@test", async ({ deps, state }) => {
      const message = "That path is inside Kiko's own folder and cannot be read.";
      const { fetcher } = fakeHost({
        "/settings": settingsRoute({ mode: "auto", workspace: "/work" }),
        "/read": () => Response.json({ ok: false, error: "protected_path", message }, { status: 403 }),
      });
      const tools = createComputerTools(deps, fetcher);
      const res = await callComputerTool(tools, "computer_read_file", { path: "~/.kiko/data/secret" });
      expect(resultText(res)).toBe(message);
      expect((res as { isError?: boolean }).isError).toBe(true);
      expect(state.ask).toBeNull();
    });
  });

  it("round trips text and binary files between the computer and Kiko", async () => {
    await withComputer("computer-save@test", async ({ deps }) => {
      const binary = new Uint8Array([0, 1, 2, 255]);
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto" }),
        "/read": (body) => {
          const path = (body as { path?: string }).path;
          return path?.endsWith("bin.dat")
            ? readResult({ path: "/work/bin.dat", size: 4, encoding: "base64", content: bytesToBase64(binary) })
            : readResult({ path: "/work/note.txt", size: 5, encoding: "utf8", content: "hello" });
        },
        "/write": (body) => {
          const path = (body as { path?: string }).path ?? "";
          return writeResult({ path, size: path.endsWith("bin.dat") ? 4 : 5 });
        },
      });
      const tools = createComputerTools(deps, fetcher);

      const savedText = await callComputerTool(tools, "computer_save_to_kiko", { path: "/work/note.txt" });
      const textSummary = JSON.parse(resultText(savedText)) as {
        id: string;
        name: string;
        size: number;
        ref: string;
      };
      expect(textSummary.name).toBe("note.txt");
      expect(textSummary.size).toBe(5);
      expect(textSummary.ref).toBe(`@file:${textSummary.id}/note.txt`);
      const storedText = await deps.domain.runPromise(deps.files.get(textSummary.id));
      expect(new TextDecoder().decode(storedText!.bytes)).toBe("hello");

      const written = await callComputerTool(tools, "computer_save_from_kiko", {
        file: textSummary.ref,
        path: "out/note.txt",
      });
      expect(resultText(written)).toContain("path: /work/out/note.txt");
      expect(resultText(written)).toContain("size: 5 bytes");
      expect(calls.find((c) => c.path === "/write")?.body).toEqual({
        path: "/work/out/note.txt",
        content: "aGVsbG8=",
        encoding: "base64",
        exact: true,
      });

      const savedBinary = await callComputerTool(tools, "computer_save_to_kiko", {
        path: "/work/bin.dat",
        name: "copy.dat",
      });
      const binarySummary = JSON.parse(resultText(savedBinary)) as { id: string; name: string; size: number; ref: string };
      expect(binarySummary.name).toBe("copy.dat");
      expect(binarySummary.size).toBe(4);
      const writtenBinary = await callComputerTool(tools, "computer_save_from_kiko", {
        file: binarySummary.id,
        path: "out/bin.dat",
      });
      expect(resultText(writtenBinary)).toContain("path: /work/out/bin.dat");
      expect(calls.filter((c) => c.path === "/write")[1]?.body).toEqual({
        path: "/work/out/bin.dat",
        content: bytesToBase64(binary),
        encoding: "base64",
        exact: true,
      });
    });
  });

  it("resolves links before deciding and asks for a link that leads outside", async () => {
    await withComputer("computer-link@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask", workspace: "/work" }),
        "/resolve": (body) => {
          expect((body as { path?: string }).path).toBe("repo/key");
          return { path: "/Users/alice/.ssh/id_ed25519", insideWorkspace: false, exists: true };
        },
        "/read": () => readResult({ path: "/Users/alice/.ssh/id_ed25519", size: 6, content: "secret" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_read_file",
        { path: "repo/key" },
        { conversationId: "conv-link", taskId: 7, readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask?.question).toBe("Read on your computer: /Users/alice/.ssh/id_ed25519");
      expect(state.ask?.summary).toContain("Outside the working folder (/work)");
      expect(state.ask?.summary).toContain('"repo/key" leads there.');
      expect(calls.some((call) => call.path === "/read")).toBe(false);

      const allowed = await callComputerTool(
        tools,
        "computer_read_file",
        { path: "repo/key" },
        {
          conversationId: "conv-link",
          taskId: 7,
          readSignal: async () => ({ kind: "value", value: { answer: "Approve" } }),
        },
      );
      expect(resultText(allowed)).toContain("secret");
      expect(calls.find((call) => call.path === "/read")?.body).toEqual({
        path: "/Users/alice/.ssh/id_ed25519",
        exact: true,
      });
    });
  });

  it("sends resolved paths with exact true for reads, lists, writes and copies", async () => {
    await withComputer("computer-resolved-paths@test", async ({ deps, state }) => {
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto", workspace: "/work" }),
        "/resolve": (body) => {
          const raw = (body as { path?: string }).path ?? "/work";
          const mapped: Record<string, string> = {
            "repo/link.txt": "/work/real.txt",
            sub: "/work/sub",
            "out/a.txt": "/work/out/a.txt",
            "out/b.txt": "/work/out/b.txt",
          };
          const path = mapped[raw] ?? normalizeTestPath(raw.startsWith("/") ? raw : `/work/${raw}`);
          return {
            path,
            insideWorkspace: path === "/work" || path.startsWith("/work/"),
            exists: true,
          };
        },
        "/read": (body) => {
          const path = (body as { path?: string }).path ?? "";
          return readResult({ path, size: 5, encoding: "utf8", content: "hello" });
        },
        "/list": (body) =>
          listResult({ path: (body as { path?: string }).path ?? "/work", entries: [] }),
        "/write": (body) => {
          const path = (body as { path?: string }).path ?? "";
          return writeResult({ path, size: 5 });
        },
      });
      const tools = createComputerTools(deps, fetcher);
      await callComputerTool(tools, "computer_read_file", { path: "repo/link.txt" });
      expect(calls.find((call) => call.path === "/read")?.body).toEqual({
        path: "/work/real.txt",
        exact: true,
      });
      await callComputerTool(tools, "computer_list_files", { path: "sub" });
      expect(calls.find((call) => call.path === "/list")?.body).toEqual({
        path: "/work/sub",
        exact: true,
      });
      await callComputerTool(tools, "computer_write_file", { path: "out/a.txt", content: "abc" });
      expect(calls.find((call) => call.path === "/write")?.body).toEqual({
        path: "/work/out/a.txt",
        content: "abc",
        encoding: "utf8",
        exact: true,
      });
      const saved = await callComputerTool(tools, "computer_save_to_kiko", { path: "repo/link.txt" });
      const savedJson = JSON.parse(resultText(saved)) as { name: string; ref: string };
      expect(savedJson.name).toBe("link.txt");
      expect(calls.filter((call) => call.path === "/read")[1]?.body).toEqual({
        path: "/work/real.txt",
        exact: true,
      });
      await callComputerTool(tools, "computer_save_from_kiko", {
        file: savedJson.ref,
        path: "out/b.txt",
      });
      expect(calls.filter((call) => call.path === "/write")[1]?.body).toEqual({
        path: "/work/out/b.txt",
        content: "aGVsbG8=",
        encoding: "base64",
        exact: true,
      });
      expect(state.ask).toBeNull();
    });
  });

  it("turns a path_changed answer into a tool error", async () => {
    await withComputer("computer-path-changed@test", async ({ deps, state }) => {
      const changed = () =>
        Response.json({ ok: false, error: "path_changed", message: "The path changed." }, { status: 409 });
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto", workspace: "/work" }),
        "/read": changed,
        "/write": changed,
        "/list": changed,
      });
      const tools = createComputerTools(deps, fetcher);
      const read = await callComputerTool(tools, "computer_read_file", { path: "notes.txt" });
      expect(resultText(read)).toBe("The path changed while this was waiting. Try again.");
      expect((read as { isError?: boolean }).isError).toBe(true);
      const write = await callComputerTool(tools, "computer_write_file", {
        path: "notes.txt",
        content: "x",
      });
      expect(resultText(write)).toBe("The path changed while this was waiting. Try again.");
      expect((write as { isError?: boolean }).isError).toBe(true);
      const list = await callComputerTool(tools, "computer_list_files", { path: "." });
      expect(resultText(list)).toBe("The path changed while this was waiting. Try again.");
      expect((list as { isError?: boolean }).isError).toBe(true);
      expect(calls.filter((call) => call.path === "/read")).toHaveLength(1);
      expect(state.ask).toBeNull();
    });
  });

  it("refuses changes in background auto mode unless the owner allowed background work", async () => {
    await withComputer("computer-bg-auto-false@test", async ({ deps, state }) => {
      state.background = true;
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto", background: false, workspace: "/work" }),
        "/exec": () => execResult(),
        "/write": () => writeResult(),
        "/read": () => readResult({ path: "/work/notes.txt", size: 2, content: "hi" }),
      });
      const tools = createComputerTools(deps, fetcher);
      const changeRefusal =
        "Background work cannot change this computer. The owner can allow it in Settings, under This computer, or do this in a conversation.";
      const readRefusal =
        "Background work cannot read outside the working folder. The owner can allow it in Settings, under This computer, or do this in a conversation.";
      const run = await callComputerTool(tools, "computer_run", { command: "echo hi" });
      expect(resultText(run)).toBe(changeRefusal);
      expect((run as { isError?: boolean }).isError).toBe(true);
      const write = await callComputerTool(tools, "computer_write_file", {
        path: "out.txt",
        content: "x",
      });
      expect(resultText(write)).toBe(changeRefusal);
      expect((write as { isError?: boolean }).isError).toBe(true);
      const read = await callComputerTool(tools, "computer_read_file", { path: "notes.txt" });
      expect(resultText(read)).toContain("hi");
      expect((read as { isError?: boolean }).isError).toBeUndefined();
      const outside = await callComputerTool(tools, "computer_read_file", { path: "/etc/passwd" });
      expect(resultText(outside)).toBe(readRefusal);
      expect((outside as { isError?: boolean }).isError).toBe(true);
      expect(calls.some((call) => call.path === "/exec" || call.path === "/write")).toBe(false);
      expect(calls.filter((call) => call.path === "/read")).toHaveLength(1);
      expect(state.ask).toBeNull();
    });
  });

  it("runs in background auto mode when the owner allowed background work", async () => {
    await withComputer("computer-bg-auto-true@test", async ({ deps, state }) => {
      state.background = true;
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "auto", background: true, workspace: "/work" }),
        "/exec": () => execResult({ stdout: "ok\n" }),
        "/write": () => writeResult({ path: "/work/out.txt", size: 1 }),
      });
      const tools = createComputerTools(deps, fetcher);
      const run = await callComputerTool(tools, "computer_run", { command: "echo ok" });
      expect(resultText(run)).toContain("ok");
      const write = await callComputerTool(tools, "computer_write_file", {
        path: "out.txt",
        content: "x",
      });
      expect(resultText(write)).toContain("path: /work/out.txt");
      expect(calls.filter((call) => call.path === "/exec")).toHaveLength(1);
      expect(calls.filter((call) => call.path === "/write")).toHaveLength(1);
      expect(state.ask).toBeNull();
    });
  });

  it("shows both the start and the end of a long command in the approval question", async () => {
    await withComputer("computer-long-command@test", async ({ deps, state }) => {
      const command = `${"a".repeat(4900)}${"Z".repeat(100)}`;
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask" }),
        "/exec": () => execResult(),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_run",
        { command },
        { conversationId: "conv-long", taskId: 8, readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask?.question).toContain("Run on your computer:\n");
      expect(state.ask?.question).toContain(command.slice(-100));
      expect(state.ask?.question).toContain("more characters");
      expect(calls.some((call) => call.path === "/exec")).toBe(false);
    });
  });

  it("shows the start of the content in the write approval summary", async () => {
    await withComputer("computer-write-summary@test", async ({ deps, state }) => {
      const content = `START-OF-CONTENT${"x".repeat(500)}`;
      const { fetcher, calls } = fakeHost({
        "/settings": settingsRoute({ mode: "ask" }),
        "/write": () => writeResult(),
      });
      const tools = createComputerTools(deps, fetcher);
      const first = await callComputerTool(
        tools,
        "computer_write_file",
        { path: "notes.txt", content },
        { conversationId: "conv-write", taskId: 9, readSignal: async () => undefined },
      );
      expect(first).toMatchObject({ kind: "sleep", signals: [OwnerAnswer.key("answer")] });
      expect(state.ask?.question).toBe("Write /work/notes.txt on your computer");
      expect(state.ask?.summary).toContain(`${content.length} bytes`);
      expect(state.ask?.summary).toContain("START-OF-CONTENT");
      expect(state.ask?.summary).toContain(content.slice(0, 300));
      expect(state.ask?.summary).toContain('"notes.txt" leads there.');
      expect(calls.some((call) => call.path === "/write")).toBe(false);
    });
  });

  it("keeps the end of long command output within the tool output limit", async () => {
    await withComputer("computer-long-output@test", async ({ deps }) => {
      const stdout = `${"H".repeat(4000)}${"M".repeat(120000)}STDOUT-END`;
      const stderr = `${"E".repeat(4000)}${"N".repeat(120000)}STDERR-END`;
      const { fetcher } = fakeHost({
        "/settings": settingsRoute({ mode: "auto" }),
        "/exec": () => execResult({ stdout, stderr }),
      });
      const tools = createComputerTools(deps, fetcher);
      const res = await callComputerTool(tools, "computer_run", { command: "big" });
      const text = resultText(res);
      expect(text).toContain("exit_code: 0");
      expect(text).toContain("H".repeat(4000));
      expect(text).toContain("E".repeat(4000));
      expect(text).toMatch(/… \d+ bytes not shown …/);
      expect(text).toContain("STDOUT-END");
      expect(text).toContain("STDERR-END");
      expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(50 * 1024);
    });
  });

  it("offers no computer tools or prompt section without the binding", async () => {
    await withComputer("computer-absent@test", async ({ deps }) => {
      const absent = createKikoExtension(deps);
      expect((absent.tools ?? []).some((tool) => tool.name.startsWith("computer_"))).toBe(false);
      expect(absent.sections?.some((section) => section.key === "kiko_computer")).toBe(false);

      const { fetcher, calls } = fakeHost({
        "/info": () => ({
          version: "0.2.0",
          platform: "darwin",
          arch: "arm64",
          hostname: "mac",
          user: "alice",
          shell: "/bin/zsh",
          selfUpdate: true,
          computer: { enabled: true, mode: "ask", workspace: "/Users/alice/Kiko" },
          update: { state: "idle", at: 0 },
        }),
      });
      const withHost = createKikoExtension(deps, fetcher);
      const names = (withHost.tools ?? []).map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "computer_run",
          "computer_read_file",
          "computer_write_file",
          "computer_list_files",
          "computer_save_to_kiko",
          "computer_save_from_kiko",
        ]),
      );
      const section = withHost.sections?.find((candidate) => candidate.key === "kiko_computer");
      expect(section).toBeDefined();
      const input = { conversationId: "sess-computer" } as never;
      const rendered = await section!.render(input, BACKGROUND_CONTEXT);
      expect(rendered).toContain("owner's own computer");
      expect(rendered).toContain("computer_run");
      expect(rendered).toContain("platform: darwin");
      expect(rendered).toContain("user: alice");
      expect(rendered).toContain("shell: /bin/zsh");
      expect(rendered).toContain("workspace: /Users/alice/Kiko");
      expect(rendered).toContain("outside it, in ask mode, the owner approves first");
      expect(rendered).toContain("off limits to these tools");
      expect(rendered).toContain("Never stop, restart, update or uninstall Kiko itself with a command");
      expect(rendered).toContain("In background work you can only read inside the working folder");
      const cached = await section!.render(input, BACKGROUND_CONTEXT);
      expect(cached).toBe(rendered);
      expect(calls.filter((call) => call.path === "/info")).toHaveLength(1);

      const failing = fakeHost({});
      const withFailing = createKikoExtension(deps, failing.fetcher);
      const fallback = withFailing.sections?.find((candidate) => candidate.key === "kiko_computer");
      const fallbackText = await fallback!.render(input, BACKGROUND_CONTEXT);
      expect(fallbackText).toContain("computer_run");
      expect(fallbackText).not.toContain("platform:");
    });
  });
});
