import { env, runInDurableObject } from "cloudflare:test";
import { newSkillId } from "@kiko/protocol";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { zipEntries } from "../src/files/zip.js";
import * as Guards from "../src/runtime/Guards.js";
import { pluginsWith } from "./support/domain.js";

const testEnv = env as unknown as Env;

const github = (requested: string[]) =>
  (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.startsWith("https://api.github.com/repos/acme/skills/commits/")) return Response.json({ sha: "5ha" });
    if (url === "https://raw.githubusercontent.com/acme/skills/5ha/skills/deal-review/SKILL.md") {
      return new Response("---\nname: deal-review\ndescription: Review open deals\n---\n# Deal review");
    }
    if (url === "https://raw.githubusercontent.com/acme/skills/5ha/SKILL.md") {
      return new Response("---\nname: acme-root\ndescription: The root skill\n---\n# Root");
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

describe("importing skills", () => {
  it("imports a skill from the forms people paste: npx skills add with --skill, a tree URL, and owner/repo", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-import-forms@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const requested: string[] = [];
      const { skills } = pluginsWith(state, {}, github(requested));
      const names = async (source: string) => (await skills.importSource(source)).map((skill) => skill.name);
      expect(await names("npx skills add https://github.com/acme/skills --skill deal-review")).toEqual(["deal-review"]);
      expect(await names("https://github.com/acme/skills.git/tree/main/skills/deal-review/")).toEqual(["deal-review"]);
      expect(await names("acme/skills")).toEqual(["acme-root"]);
      expect(requested.filter((url) => url.includes("/commits/"))).toEqual([
        "https://api.github.com/repos/acme/skills/commits/main",
        "https://api.github.com/repos/acme/skills/commits/main",
        "https://api.github.com/repos/acme/skills/commits/main",
      ]);
      expect(skills.get("deal-review")?.description).toBe("Review open deals");
    });
  });

  it("keeps a minted skill id as the skill's key instead of slugifying it", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-minted-id@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { skills } = pluginsWith(state);
      const id = newSkillId();
      const saved = await skills.upsert({ name: id, bodyMd: "# Untitled skill" });
      expect(saved.name).toBe(id);
      expect(skills.get(id)?.name).toBe(id);
    });
  });

  it("fails an import as unreachable when GitHub cannot be reached, and when the skill file is missing", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-import-failures@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const down = pluginsWith(state, {}, (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch);
      await expect(down.skills.importSource("acme/skills")).rejects.toMatchObject({ _tag: "SkillImportFailed", reason: "unreachable" });
      const { skills } = pluginsWith(state, {}, github([]));
      await expect(skills.importSource("acme/skills/skills/missing")).rejects.toMatchObject({ _tag: "SkillImportFailed", reason: "github_fetch" });
    });
  });

  it("fails an import that would exceed the slice's subrequest budget", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-import-budget@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { domain, skills } = pluginsWith(state, {}, github([]));
      domain.runSync(Guards.Guards.use((guards) => guards.recordSubrequest(35)));
      await expect(skills.importSource("acme/skills")).rejects.toMatchObject({ _tag: "SubrequestBudgetError", limit: 35 });
    });
  });

  it("imports nested companion folders (scripts, references) even when api.github.com returns 403", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-import-subfolders-403@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const sha = "c82f95bc9d46711013adb11f692bcd915f559ce0";
      const zipBytes = await Effect.runPromise(
        zipEntries({
          "skills-main/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: Work with PDFs\n---\n# PDF",
          "skills-main/skills/pdf/forms.md": "# Forms guide",
          "skills-main/skills/pdf/scripts/fill.py": "print('filled')",
          "skills-main/skills/pdf/references/spec.md": "# PDF spec",
        }),
      );
      const pktLine = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
      const infoRefs =
        pktLine("# service=git-upload-pack\n") +
        "0000" +
        pktLine(`${sha} HEAD\0symref=HEAD:refs/heads/main\n`) +
        pktLine(`${sha} refs/heads/main\n`) +
        "0000";
      const mocked = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/")) {
          return new Response("rate limit exceeded", { status: 403 });
        }
        if (url === "https://github.com/anthropics/skills.git/info/refs?service=git-upload-pack") {
          return new Response(infoRefs, { status: 200 });
        }
        if (url === `https://raw.githubusercontent.com/anthropics/skills/${sha}/skills/pdf/SKILL.md`) {
          return new Response("---\nname: pdf\ndescription: Work with PDFs\n---\n# PDF");
        }
        if (url === `https://codeload.github.com/anthropics/skills/zip/${sha}`) {
          return new Response(zipBytes, { status: 200, headers: { "content-type": "application/zip" } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const { skills } = pluginsWith(state, {}, mocked);
      const imported = await skills.importSource("https://github.com/anthropics/skills/tree/main/skills/pdf");
      expect(imported.map((s) => s.name)).toEqual(["pdf"]);
      expect(skills.readFile("pdf", "forms.md")).toBe("# Forms guide");
      expect(skills.readFile("pdf", "scripts/fill.py")).toBe("print('filled')");
      expect(skills.readFile("pdf", "references/spec.md")).toBe("# PDF spec");
    });
  });

  it("preserves an explicit branch ref when api.github.com returns 403", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-import-explicit-ref-403@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const mainSha = "1111111111111111111111111111111111111111";
      const v1Sha = "2222222222222222222222222222222222222222";
      const zipBytes = await Effect.runPromise(
        zipEntries({
          "repo-v1/skills/review/SKILL.md": "---\nname: review\ndescription: v1 review\n---\n# v1",
          "repo-v1/skills/review/notes.md": "v1 notes",
        }),
      );
      const pktLine = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
      const infoRefs =
        pktLine("# service=git-upload-pack\n") +
        "0000" +
        pktLine(`${mainSha} HEAD\0symref=HEAD:refs/heads/main\n`) +
        pktLine(`${mainSha} refs/heads/main\n`) +
        pktLine(`${v1Sha} refs/heads/v1\n`) +
        "0000";
      const mocked = (async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("https://api.github.com/")) {
          return new Response("rate limit exceeded", { status: 403 });
        }
        if (url === "https://github.com/acme/repo.git/info/refs?service=git-upload-pack") {
          return new Response(infoRefs, { status: 200 });
        }
        if (url === `https://raw.githubusercontent.com/acme/repo/${v1Sha}/skills/review/SKILL.md`) {
          return new Response("---\nname: review\ndescription: v1 review\n---\n# v1");
        }
        if (url === `https://codeload.github.com/acme/repo/zip/${v1Sha}`) {
          return new Response(zipBytes, { status: 200, headers: { "content-type": "application/zip" } });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const { skills } = pluginsWith(state, {}, mocked);
      const imported = await skills.importSource("https://github.com/acme/repo/tree/v1/skills/review");
      expect(imported[0]?.commitSha).toBe(v1Sha);
      expect(imported[0]?.description).toBe("v1 review");
      expect(skills.readFile("review", "notes.md")).toBe("v1 notes");
    });
  });

  it("finds a skill by its display name to delete it, and lists installed skills with their descriptions", async () => {
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName("skills-names@test"));
    await runInDurableObject(stub, async (_instance, state) => {
      const { skills } = pluginsWith(state);
      await skills.upsert({ bodyMd: "---\nname: deal-review\ndescription: Review open deals\n---\n# Deals" });
      expect(skills.renderIndex()).toBe("- deal-review — Review open deals");
      expect(skills.delete("Deal Review")).toBe(true);
      expect(skills.get("deal-review")).toBeUndefined();
    });
  });
});
