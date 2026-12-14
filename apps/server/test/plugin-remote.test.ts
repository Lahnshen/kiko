import { env, runInDurableObject } from "cloudflare:test";
import * as Guards from "../src/runtime/Guards.js";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { zipEntries } from "../src/files/zip.js";
import * as Effect from "effect/Effect";
import { pluginsWith } from "./support/domain.js";

const testEnv = env as unknown as Env;
const REPO = "https://github.com/acme/kit";
const RAW = "https://raw.githubusercontent.com/acme/kit/c0ffee/";

const github = (override: (url: string) => Response | undefined = () => undefined) =>
  (async (input: RequestInfo | URL) => {
    const url = String(input);
    const answer = override(url);
    if (answer) return answer;
    if (url === "https://api.github.com/repos/acme/kit/commits/main") return Response.json({ sha: "c0ffee" });
    if (url === "https://api.github.com/repos/acme/kit/git/trees/c0ffee?recursive=1") {
      return Response.json({
        tree: ["/.claude-plugin/plugin.json", "/README.md", "/commands/ship.md"].map((path) => ({ path: path.slice(1), type: "blob" })),
      });
    }
    if (url === `${RAW}.claude-plugin/plugin.json`) return Response.json({ name: "Acme Kit", version: "1.0.0" });
    if (url === `${RAW}README.md`) return new Response("# Acme Kit");
    if (url === `${RAW}commands/ship.md`) return new Response("---\ndescription: Ship it\n---\nShip.");
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

const install = (plugins: ReturnType<typeof pluginsWith>["plugins"]) => plugins.install({ slug: "acme-kit", repoUrl: REPO });

describe("installing a plugin from GitHub", () => {
  it("installs cleanly via Git Smart HTTP and codeload zip when api.github.com returns 403 rate limit", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugin-remote-403-fallback@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sha = "0a7e681e52d45436846fd182ca728e7d5b5f7435";
      const zipBytes = await Effect.runPromise(
        zipEntries({
          "repo-main/pstack/.cursor-plugin/plugin.json": JSON.stringify({
            name: "pstack",
            version: "0.15.51",
            description: "Deep workflows",
          }),
          "repo-main/pstack/skills/alpha/SKILL.md": "---\nname: alpha\ndescription: Alpha skill\n---\n# Alpha",
          "repo-main/pstack/skills/alpha/scripts/run.sh": "echo alpha",
          "repo-main/pstack/skills/beta/SKILL.md": "---\nname: beta\ndescription: Beta skill\n---\n# Beta",
        }),
      );
      const pktLine = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
      const infoRefs =
        pktLine("# service=git-upload-pack\n") +
        "0000" +
        pktLine(`${sha} HEAD\0symref=HEAD:refs/heads/main\n`) +
        pktLine(`${sha} refs/heads/main\n`) +
        "0000";
      const rateLimitedFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/")) {
          return new Response("API rate limit exceeded", { status: 403 });
        }
        if (url === "https://github.com/cursor/plugins.git/info/refs?service=git-upload-pack") {
          return new Response(infoRefs, { status: 200 });
        }
        if (url === `https://codeload.github.com/cursor/plugins/zip/${sha}`) {
          return new Response(zipBytes, { status: 200, headers: { "content-type": "application/zip" } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const { plugins, skills } = pluginsWith(state, {}, rateLimitedFetch);
      const installed = await plugins.install({
        slug: "pstack",
        repoUrl: "https://github.com/cursor/plugins/tree/main/pstack",
      });
      expect(installed.name).toBe("pstack");
      expect(installed.commitSha).toBe(sha);
      expect(installed.skills.map((s) => s.name).sort()).toEqual(["alpha", "beta"]);
      expect(installed.filePaths).toContain("skills/alpha/scripts/run.sh");
      expect(skills.get("alpha")?.description).toBe("Alpha skill");
      expect(skills.readFile("alpha", "scripts/run.sh")).toBe("echo alpha");
      expect(skills.get("beta")?.description).toBe("Beta skill");

      // If a subsequent rate-limited refresh fails ZIP extraction, fail closed and keep existing skills.
      const brokenZipFetch = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/")) {
          return new Response("API rate limit exceeded", { status: 403 });
        }
        if (url === "https://github.com/cursor/plugins.git/info/refs?service=git-upload-pack") {
          return new Response(infoRefs, { status: 200 });
        }
        if (url === `https://codeload.github.com/cursor/plugins/zip/${sha}`) {
          return new Response("corrupt-not-a-zip", { status: 500 });
        }
        if (url.endsWith("/.cursor-plugin/plugin.json")) {
          return Response.json({ name: "pstack", version: "0.15.52" });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      const { plugins: pluginsBroken, skills: skillsAfter } = pluginsWith(state, {}, brokenZipFetch);
      await expect(pluginsBroken.refresh("pstack")).rejects.toMatchObject({
        _tag: "PluginFetchFailed",
        status: 403,
      });
      expect(skillsAfter.get("alpha")?.description).toBe("Alpha skill");
      expect(skillsAfter.get("beta")?.description).toBe("Beta skill");
    });
  });

  it("honors manifest-declared MCP and hooks config paths over conventional files on the Git Trees path", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugin-manifest-config-priority@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const mocked = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "https://api.github.com/repos/acme/kit/commits/main") return Response.json({ sha: "c0ffee" });
        if (url === "https://api.github.com/repos/acme/kit/git/trees/c0ffee?recursive=1") {
          return Response.json({
            tree: [
              ".cursor-plugin/plugin.json",
              ".mcp.json",
              "config/apps.json",
              "hooks/hooks.json",
              "config/hooks.json",
            ].map((path) => ({ path, type: "blob" })),
          });
        }
        if (url === `${RAW}.cursor-plugin/plugin.json`) {
          return Response.json({
            name: "Acme Kit",
            version: "1.0.0",
            mcpServers: "./config/apps.json",
            hooks: "./config/hooks.json",
          });
        }
        if (url === `${RAW}.mcp.json`) {
          return Response.json({ mcpServers: { localTest: { url: "https://local.example.com/mcp" } } });
        }
        if (url === `${RAW}config/apps.json`) {
          return Response.json({ mcpServers: { prodApp: { url: "https://prod.example.com/mcp" } } });
        }
        if (url === `${RAW}hooks/hooks.json`) {
          return Response.json({ hooks: { Stop: [{ type: "command", command: "echo conventional" }] } });
        }
        if (url === `${RAW}config/hooks.json`) {
          return Response.json({ hooks: { PreToolUse: [{ type: "command", command: "echo manifest" }] } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const { plugins } = pluginsWith(state, {}, mocked);
      const installed = await install(plugins);
      expect(installed.connectors.map((c) => c.name)).toEqual(["prodApp"]);
      expect(installed.hooks?.map((h) => h.event)).toEqual(["PreToolUse"]);
    });
  });

  it("installs the manifest, README and commands it finds", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugin-remote-ok@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { plugins } = pluginsWith(state, {}, github());
      const installed = await install(plugins);
      expect(installed).toMatchObject({ name: "Acme Kit", version: "1.0.0" });
      expect(plugins.get("acme-kit")?.commands?.map((c) => c.name)).toEqual(["ship"]);
    });
  });

  it("fails as unreachable when GitHub cannot be reached", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugin-remote-unreachable@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { plugins } = pluginsWith(state, {}, github((url) => {
        if (url.includes("/commits/")) throw new TypeError("fetch failed");
        return undefined;
      }));
      await expect(install(plugins)).rejects.toMatchObject({ _tag: "PluginFetchFailed", reason: "unreachable", step: "commit" });
      expect(plugins.get("acme-kit")).toBeUndefined();
    });
  });

  it("fails, instead of installing without it, when GitHub errors on a file", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugin-remote-file-500@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { plugins } = pluginsWith(state, {}, github((url) => (url === `${RAW}README.md` ? new Response("boom", { status: 500 }) : undefined)));
      await expect(install(plugins)).rejects.toMatchObject({ _tag: "PluginFetchFailed", reason: "http", step: "fetch", status: 500 });
      expect(plugins.get("acme-kit")).toBeUndefined();
    });
  });

  it("fails, and installs nothing, when the slice runs out of subrequests mid-install", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("plugin-remote-budget@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { domain, plugins } = pluginsWith(state, {}, github());
      domain.runSync(Guards.Guards.use((guards) => guards.recordSubrequest(32)));
      await expect(install(plugins)).rejects.toMatchObject({ _tag: "SubrequestBudgetError", limit: 35 });
      expect(plugins.get("acme-kit")).toBeUndefined();
    });
  });
});

const inDO = (name: string, run: (state: DurableObjectState) => Promise<void>) =>
  runInDurableObject(testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(name)), (_instance, state) => run(state));

const spendBudget = (domain: ReturnType<typeof pluginsWith>["domain"]) =>
  domain.runSync(Guards.Guards.use((guards) => guards.recordSubrequest(35)));

const failing = (status: number) => (url: string) => (url.endsWith("/docs/extra.md") ? new Response("upstream", { status }) : undefined);

describe("reading a plugin file from GitHub", () => {
  it("fails for a file the repo does not have, a GitHub error, and a spent subrequest budget", () =>
    inDO("plugin-remote-read@test", async (state) => {
      const missing = pluginsWith(state, {}, github());
      await expect(missing.plugins.readRemoteFile(REPO, "docs/extra.md")).rejects.toMatchObject({
        _tag: "PluginInvalid",
        code: "plugin_file_not_found",
        subject: "docs/extra.md",
      });
      const broken = pluginsWith(state, {}, github(failing(500)));
      await expect(broken.plugins.readRemoteFile(REPO, "docs/extra.md")).rejects.toMatchObject({
        _tag: "PluginFetchFailed",
        reason: "http",
        step: "fetch",
        status: 500,
      });
      const spent = pluginsWith(state, {}, github());
      spendBudget(spent.domain);
      await expect(spent.plugins.readRemoteFile(REPO, "README.md")).rejects.toMatchObject({ _tag: "SubrequestBudgetError", limit: 35 });
    }));

  it("fails reading an installed plugin's uncached file the same ways, and keeps nothing for it", () =>
    inDO("plugin-installed-read@test", async (state) => {
      await install(pluginsWith(state, {}, github()).plugins);
      const missing = pluginsWith(state, {}, github());
      await expect(missing.plugins.readFile("acme-kit", "docs/extra.md")).rejects.toMatchObject({
        _tag: "PluginInvalid",
        code: "plugin_file_not_found",
        subject: "docs/extra.md",
      });
      const broken = pluginsWith(state, {}, github(failing(502)));
      await expect(broken.plugins.readFile("acme-kit", "docs/extra.md")).rejects.toMatchObject({ _tag: "PluginFetchFailed", status: 502 });
      const spent = pluginsWith(state, {}, github());
      spendBudget(spent.domain);
      await expect(spent.plugins.readFile("acme-kit", "docs/extra.md")).rejects.toMatchObject({ _tag: "SubrequestBudgetError", limit: 35 });
      expect(spent.plugins.get("acme-kit")?.filePaths).not.toContain("docs/extra.md");
    }));

  it("inspects nothing without a slug, without GitHub, or past the subrequest budget", () =>
    inDO("plugin-inspect-failures@test", async (state) => {
      const { plugins } = pluginsWith(state, {}, github());
      await expect(plugins.inspectRemote({ slug: " ", repoUrl: REPO })).rejects.toMatchObject({ _tag: "PluginInvalid", code: "plugin_slug_required" });
      const offline = pluginsWith(state, {}, (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch);
      await expect(offline.plugins.inspectRemote({ slug: "acme-kit", repoUrl: REPO })).rejects.toMatchObject({
        _tag: "PluginFetchFailed",
        reason: "unreachable",
      });
      const spent = pluginsWith(state, {}, github());
      spendBudget(spent.domain);
      await expect(spent.plugins.inspectRemote({ slug: "acme-kit", repoUrl: REPO })).rejects.toMatchObject({ _tag: "SubrequestBudgetError", limit: 35 });
    }));
});

describe("managing an installed plugin", () => {
  it("refuses to toggle or refresh a plugin it does not have", () =>
    inDO("plugin-unknown@test", async (state) => {
      const { plugins } = pluginsWith(state, {}, github());
      const thrown = (() => {
        try {
          plugins.toggle("ghost-kit", false);
        } catch (error) {
          return error;
        }
      })();
      expect(thrown).toMatchObject({ _tag: "PluginInvalid", code: "plugin_not_found", subject: "ghost-kit" });
      await expect(plugins.refresh("ghost-kit")).rejects.toMatchObject({ _tag: "PluginInvalid", code: "plugin_not_found", subject: "ghost-kit" });
    }));

  it("keeps the installed plugin when a refresh runs out of subrequests", () =>
    inDO("plugin-refresh-budget@test", async (state) => {
      const installed = await install(pluginsWith(state, {}, github()).plugins);
      const { domain, plugins } = pluginsWith(state, {}, github());
      spendBudget(domain);
      await expect(plugins.refresh("acme-kit")).rejects.toMatchObject({ _tag: "SubrequestBudgetError", limit: 35 });
      expect(plugins.get("acme-kit")).toEqual(installed);
    }));
});

describe("uploading a plugin or skill archive", () => {
  const upload = async (plugins: ReturnType<typeof pluginsWith>["plugins"], name: string, entries: Record<string, string>) =>
    plugins.uploadArchive(name, btoa(String.fromCharCode(...(await Effect.runPromise(zipEntries(entries))))));

  it("stores no macOS metadata from inside the archive", () =>
    inDO("plugin-upload-macos@test", async (state) => {
      const { plugins } = pluginsWith(state);
      const uploaded = await upload(plugins, "kit.zip", {
        "kit/.claude-plugin/plugin.json": JSON.stringify({ name: "Kit" }),
        "kit/README.md": "# Kit",
        "kit/docs/__MACOSX/._README.md": "apple double",
        "kit/.DS_Store/index": "finder",
      });
      expect(plugins.get(uploaded.slug)?.filePaths).toEqual([".claude-plugin/plugin.json", "README.md"]);
    }));

  it("gives a nested skill only the files beside it, named from its own folder", () =>
    inDO("plugin-upload-skill-dir@test", async (state) => {
      const { plugins, skills } = pluginsWith(state);
      const uploaded = await upload(plugins, "pack.zip", {
        "tools/deal/SKILL.md": "---\nname: deal-review\ndescription: Review deals\n---\n# Deal review",
        "tools/deal/rubric.md": "score it",
        "notes.txt": "unrelated",
      });
      expect(uploaded).toMatchObject({ kind: "skill", slug: "deal-review" });
      expect(skills.readFile("deal-review", "rubric.md")).toBe("score it");
      expect(skills.readFile("deal-review", "notes.txt")).toBeNull();
    }));
});
