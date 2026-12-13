import { env, runInDurableObject } from "cloudflare:test";
import { SELF } from "./support/self.js";
import { describe, expect, it } from "vitest";
import type { TockDO } from "../src/do/index.js";
import { Backup } from "../src/files/Backup.js";
import { Files } from "../src/files/Files.js";
import { InvalidBackup } from "../src/files/backup-shared.js";
import * as Effect from "effect/Effect";
import { isZipLimitError, unzipFiltered as unzipFilteredEffect, zipEntries as zipEntriesEffect } from "../src/files/zip.js";
import type { WorkerEnv as Env } from "../src/worker-env.js";
import { extractDocument as extractDocumentText, filesWith, runtimeFor } from "./support/domain.js";

/** The ZIP helpers as promises, for test fixtures. */
const unzipFiltered = (...args: Parameters<typeof unzipFilteredEffect>) => Effect.runPromise(unzipFilteredEffect(...args));
const zipEntries = (...args: Parameters<typeof zipEntriesEffect>) => Effect.runPromise(zipEntriesEffect(...args));

const importPortableZip = (state: DurableObjectState, zipBytes: Uint8Array) =>
  runtimeFor(state).runPromise(Backup.use((backup) => backup.importZip(zipBytes)));

const testEnv = env as unknown as Env;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const strToU8 = (s: string) => utf8Encoder.encode(s);
const strFromU8 = (b: Uint8Array) => utf8Decoder.decode(b);

function buildMinimalPdf(pages: readonly string[]): Uint8Array {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [0];
  let bytePos = 0;

  const pushStr = (s: string) => {
    const b = enc.encode(s);
    chunks.push(b);
    bytePos += b.byteLength;
  };
  const addObj = (id: number, body: string) => {
    offsets[id] = bytePos;
    pushStr(`${id} 0 obj\n${body}\nendobj\n`);
  };

  pushStr("%PDF-1.4\n");
  addObj(1, `<< /Type /Catalog /Pages 2 0 R >>`);
  const kids = pages.map((_, idx) => `${4 + idx * 2} 0 R`).join(" ");
  addObj(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);
  addObj(3, `<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>`);

  for (let i = 0; i < pages.length; i++) {
    const pageObjId = 4 + i * 2;
    const contentObjId = 5 + i * 2;
    const escaped = pages[i]!.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
    const streamLen = enc.encode(stream).byteLength;
    addObj(
      pageObjId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjId} 0 R >>`,
    );
    addObj(contentObjId, `<< /Length ${streamLen} >>\nstream\n${stream}endstream`);
  }

  const totalObjs = 4 + pages.length * 2;
  const xrefPos = bytePos;
  pushStr(`xref\n0 ${totalObjs}\n0000000000 65535 f \n`);
  for (let id = 1; id < totalObjs; id++) {
    pushStr(`${String(offsets[id]!).padStart(10, "0")} 00000 n \n`);
  }
  pushStr(`trailer\n<< /Size ${totalObjs} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  const out = new Uint8Array(bytePos);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

async function buildSampleDocx(): Promise<Uint8Array> {
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Quarterly Strategy &amp; Budget Review</w:t></w:r></w:p>
    <w:p><w:r><w:t>Targets: &lt;50ms latency &#x2014; zero downtime.</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Team</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Edge Runtime</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Alice</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;
  const headerXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>CONFIDENTIAL ROADMAP</w:t></w:r></w:p>
</w:hdr>`;
  return zipEntries({
    "word/document.xml": documentXml,
    "word/header1.xml": headerXml,
    "word/media/skipped-image.png": new Uint8Array(128 * 1024).fill(0xab),
  });
}

async function buildSampleXlsx(): Promise<Uint8Array> {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheets>
    <sheet name="Revenue" sheetId="1"/>
    <sheet name="Notes" sheetId="2"/>
  </sheets>
</workbook>`;
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="4" uniqueCount="4">
  <si><t>Quarter</t></si>
  <si><t>ARR &amp; Growth</t></si>
  <si><t>Q1</t></si>
  <si><r><t>Active</t></r><r><t> Flag</t></r></si>
</sst>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="s"><v>3</v></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>425000</v></c>
      <c r="C2" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>`;
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>Status</t></is></c>
      <c r="C1" t="inlineStr"><is><t>Approved</t></is></c>
    </row>
  </sheetData>
</worksheet>`;
  return zipEntries({
    "xl/workbook.xml": workbookXml,
    "xl/sharedStrings.xml": sharedStringsXml,
    "xl/worksheets/sheet1.xml": sheet1Xml,
    "xl/worksheets/sheet2.xml": sheet2Xml,
    "xl/media/huge-chart.png": new Uint8Array(128 * 1024).fill(0xcd),
  });
}

describe("Wave 3 document ingestion", () => {
  it("extracts text and page count from a real PDF via lazy unpdf in workerd", async () => {
    const pdfBytes = buildMinimalPdf([
      "Invoice 9042 for Acme Cloud Services",
      "Total due 1250 USD payable net 30",
    ]);
    const extracted = await extractDocumentText(pdfBytes, "invoice-9042.pdf", "application/pdf");
    expect(extracted.kind).toBe("pdf");
    expect(extracted.text).toContain("Invoice 9042 for Acme Cloud Services");
    expect(extracted.text).toContain("Total due 1250 USD payable net 30");
    expect(extracted.metadata?.pages).toBe(2);
  });

  it("extracts paragraphs, decoded entities, headers, and tables from a real DOCX ZIP", async () => {
    const docxBytes = await buildSampleDocx();
    const extracted = await extractDocumentText(
      docxBytes,
      "roadmap.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    expect(extracted.kind).toBe("docx");
    expect(extracted.text).toContain("CONFIDENTIAL ROADMAP");
    expect(extracted.text).toContain("Quarterly Strategy & Budget Review");
    expect(extracted.text).toContain("Targets: <50ms latency — zero downtime.");
    expect(extracted.text).toContain("| Team | Owner |");
    expect(extracted.text).toContain("| Edge Runtime | Alice |");
    expect(extracted.metadata?.paragraphs).toBe(2);
    expect(extracted.metadata?.tables).toBe(1);
  });

  it("extracts shared strings, sheet names, sparse columns, and Markdown tables from a real XLSX ZIP", async () => {
    const xlsxBytes = await buildSampleXlsx();
    const extracted = await extractDocumentText(
      xlsxBytes,
      "financials.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(extracted.kind).toBe("xlsx");
    expect(extracted.text).toContain("## Revenue");
    expect(extracted.text).toContain("| Quarter | ARR & Growth | Active Flag |");
    expect(extracted.text).toContain("| Q1 | 425000 | TRUE |");
    expect(extracted.text).toContain("## Notes");
    expect(extracted.text).toContain("| Status |  | Approved |");
    expect(extracted.metadata?.sheetCount).toBe(2);
    expect(extracted.metadata?.sheets).toEqual(["Revenue", "Notes"]);
  });

  it("parses CSV and TSV into compact Markdown tables via papaparse", async () => {
    const csv = "name,role,city\nAda,Staff Engineer,\"London, UK\"\nLinus,Architect,Portland\n";
    const extracted = await extractDocumentText(strToU8(csv), "team.csv", "text/csv");
    expect(extracted.kind).toBe("csv");
    expect(extracted.text).toContain("| name | role | city |");
    expect(extracted.text).toContain("| Ada | Staff Engineer | London, UK |");
    expect(extracted.metadata?.rows).toBe(3);
    expect(extracted.metadata?.columns).toBe(3);

    const tsv = "metric\tvalue\np95\t18ms\n";
    const extractedTsv = await extractDocumentText(strToU8(tsv), "metrics.tsv", "text/tab-separated-values");
    expect(extractedTsv.kind).toBe("csv");
    expect(extractedTsv.text).toContain("| metric | value |");
    expect(extractedTsv.text).toContain("| p95 | 18ms |");
    expect(extractedTsv.metadata?.delimiter).toBe("\t");
  });

  it("parses ICS calendar invites via ical.js with summary, timestamps, location, organizer, and attendees", async () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Kiko//Calendar Test//EN",
      "BEGIN:VEVENT",
      "UID:wave3-review-001@kiko.local",
      "DTSTAMP:20261206T050000Z",
      "DTSTART:20261210T170000Z",
      "DTEND:20261210T180000Z",
      "SUMMARY:Wave 3 Launch Readiness Review",
      "LOCATION:Conference Room Nebula",
      "ORGANIZER;CN=Keyur Patel:mailto:keyur@kiko.local",
      "ATTENDEE;CN=Maya Lin;PARTSTAT=ACCEPTED:mailto:maya@kiko.local",
      "ATTENDEE;CN=Samir Rao;PARTSTAT=TENTATIVE:mailto:samir@kiko.local",
      "DESCRIPTION:Walk through document ingestion and backup verification.",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const extracted = await extractDocumentText(strToU8(ics), "launch-review.ics", "text/calendar");
    expect(extracted.kind).toBe("ics");
    expect(extracted.text).toContain("Event: Wave 3 Launch Readiness Review");
    expect(extracted.text).toContain("Start: 2026-12-10T17:00:00Z");
    expect(extracted.text).toContain("End: 2026-12-10T18:00:00Z");
    expect(extracted.text).toContain("Location: Conference Room Nebula");
    expect(extracted.text).toContain("Organizer: Keyur Patel <keyur@kiko.local>");
    expect(extracted.text).toContain("Maya Lin <maya@kiko.local> (ACCEPTED)");
    expect(extracted.text).toContain("Samir Rao <samir@kiko.local> (TENTATIVE)");
    expect(extracted.metadata?.eventCount).toBe(1);
  });

  it("returns plain text for UTF-8 code/docs and binary null text for unsupported binary payloads", async () => {
    const md = await extractDocumentText(strToU8("# Architecture\nZero Workers AI."), "notes.md", "text/markdown");
    expect(md).toEqual({ kind: "text", text: "# Architecture\nZero Workers AI." });

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const bin = await extractDocumentText(png, "screenshot.png", "image/png");
    expect(bin).toEqual({ kind: "binary", text: null });

    const rawBytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x02]);
    const unknownBin = await extractDocumentText(rawBytes, "blob.dat", "application/octet-stream");
    expect(unknownBin).toEqual({ kind: "binary", text: null });
  });
});

describe("Wave 3 FileStore FTS5 indexing & readExtracted", () => {
  it("indexes PDF/DOCX/CSV/ICS into tock_files_fts on put, searches with snippets, reads extracted text, and cleans up on delete", async () => {
    const owner = "w10-files-fts@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    const pdfMeta = await stub.uploadFile(
      "acme-invoice.pdf",
      "application/pdf",
      buildMinimalPdf(["Photonic Lattice Spectrometer invoice 7781"]),
      "sess-1",
    );
    const docxMeta = await stub.uploadFile(
      "roadmap.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      await buildSampleDocx(),
      "sess-1",
    );
    const pngMeta = await stub.uploadFile(
      "avatar.png",
      "image/png",
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      "sess-1",
    );

    const pdfHits = await stub.searchFiles("Spectrometer", 10);
    expect(pdfHits.length).toBe(1);
    expect(pdfHits[0]!.fileId).toBe(pdfMeta.id);
    expect(pdfHits[0]!.name).toBe("acme-invoice.pdf");
    expect(pdfHits[0]!.snippet).toContain("Spectrometer");

    const docxHits = await stub.searchFiles("downtime", 10);
    expect(docxHits.some((h) => h.fileId === docxMeta.id)).toBe(true);

    const readExtracted = (id: string) => runInDurableObject(stub, (instance: TockDO) => instance.domain.runPromise(Files.use((files) => files.readExtracted(id))));
    const extractedPdf = await readExtracted(pdfMeta.id);
    expect(extractedPdf?.kind).toBe("pdf");
    expect(extractedPdf?.text).toContain("Photonic Lattice Spectrometer invoice 7781");
    expect(extractedPdf?.metadata?.pages).toBe(1);

    const extractedPng = await readExtracted(pngMeta.id);
    expect(extractedPng?.kind).toBe("binary");
    expect(extractedPng?.text).toBeNull();

    const deleted = await runInDurableObject(stub, async (_instance, state) => {
      return filesWith(state).delete(pdfMeta.id);
    });
    expect(deleted).toBe(true);

    const hitsAfterDelete = await stub.searchFiles("Spectrometer", 10);
    expect(hitsAfterDelete).toEqual([]);
  });

  it("runs R2 upload and document extraction concurrently and caps indexed FTS text at 64 KB", async () => {
    const owner = "w10-r2-parallel@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    const result = await runInDurableObject(stub, async (_instance, state) => {
      let r2PutStarted = false;
      let r2PutCompleted = false;
      const storedObjects = new Map<string, Uint8Array>();

      const fakeBucket = {
        async put(key: string, value: Uint8Array) {
          r2PutStarted = true;
          await new Promise((resolve) => setTimeout(resolve, 15));
          storedObjects.set(key, value.slice());
          r2PutCompleted = true;
          return null;
        },
        async get(key: string) {
          const data = storedObjects.get(key);
          if (!data) return null;
          return {
            async arrayBuffer() {
              return data.slice().buffer;
            },
          };
        },
        async delete(key: string) {
          storedObjects.delete(key);
        },
      } as unknown as R2Bucket;

      const store = filesWith(state, fakeBucket);
      const bigText = `startmarker ${"a".repeat(80 * 1024)} endmarker_beyond_64k`;
      const meta = await store.put("large-log.txt", "text/plain", strToU8(bigText));
      const ftsRow = state.storage.sql
        .exec<{ text: string }>(`SELECT text FROM tock_files_fts WHERE file_id = ?`, meta.id)
        .one();
      const indexedBytes = strToU8(String(ftsRow.text)).byteLength;
      const startHits = store.search("startmarker");
      const endHits = store.search("endmarker_beyond_64k");
      return {
        r2PutStarted,
        r2PutCompleted,
        storageKind: meta.storageKind,
        indexedBytes,
        startHitCount: startHits.length,
        endHitCount: endHits.length,
      };
    });

    expect(result.r2PutStarted).toBe(true);
    expect(result.r2PutCompleted).toBe(true);
    expect(result.storageKind).toBe("r2");
    expect(result.indexedBytes).toBeLessThanOrEqual(64 * 1024);
    expect(result.startHitCount).toBe(1);
    expect(result.endHitCount).toBe(0);
  });
});

describe("Wave 3 portable ZIP backup and restore", () => {
  it("round-trips GET /api/export to fresh DO POST /api/import without leaking any secrets", async () => {
    const sourceOwner = "w10-export-src@test";
    const targetOwner = "w10-export-dst@test";
    const srcStub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(sourceOwner)) as DurableObjectStub<TockDO>;
    const dstStub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(targetOwner)) as DurableObjectStub<TockDO>;

    const secretPlaintext = "[redacted]";
    await srcStub.setSecret("stripe_api_key", secretPlaintext, "Stripe production key");
    await srcStub.upsertSkill({
      name: "release-check",
      description: "Verify release checklist",
      bodyMd: "# Release Check\nRun typecheck, lint, and tests.",
      files: { "check.sh": "bun run check" },
    });

    const seededCounts = await runInDurableObject(srcStub, async (_instance, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      sql.exec(
        `UPDATE tock_memory_core SET content = ?, version = 2, updated_at = ? WHERE id = 1`,
        "# Core Profile\nOwner prefers concise engineering updates.",
        now,
      );
      sql.exec(
        `INSERT INTO tock_memory_items
           (id, kind, topic, content, keywords, source_session_id, channel_id, superseded_by, embedding, created_at)
         VALUES (?, 'decision', 'projects', ?, ?, 'main', NULL, NULL, NULL, ?)`,
        "mem-active-1",
        "Use fflate level 1 for portable DO backups",
        "fflate backup zip",
        now - 2000,
      );
      sql.exec(
        `INSERT INTO tock_memory_fts (id, content, keywords) VALUES (?, ?, ?)`,
        "mem-active-1",
        "Use fflate level 1 for portable DO backups",
        "fflate backup zip",
      );
      sql.exec(
        `INSERT INTO tock_memory_items
           (id, kind, topic, content, keywords, source_session_id, channel_id, superseded_by, embedding, created_at)
         VALUES (?, 'fact', 'other', 'Superseded old note', '', 'main', NULL, 'mem-active-1', NULL, ?)`,
        "mem-old-2",
        now - 3000,
      );
      sql.exec(
        `INSERT INTO tock_channel_memory (channel_id, content, version, updated_at)
         VALUES (?, ?, 1, ?)`,
        "eng-ops",
        "# Eng Ops\nDeploy window is Tuesday 10:00 UTC.",
        now,
      );
      sql.exec(
        `INSERT INTO tock_workspace_files (path, content, size, updated_at)
         VALUES (?, ?, ?, ?)`,
        "/workspace/notes/architecture.md",
        "# Wave 3\nPortable backup notes.",
        32,
        now,
      );
      sql.exec(
        `INSERT INTO tock_routines
           (id, name, schedule, schedule_type, prompt, check_script, quiet_if_unchanged, last_hash,
            enabled, scheduler_job_id, last_run_at, channel_id, watch_kind, watch_target,
            auto_delete_on_match, surface_id, updated_at)
         VALUES (?, 'Morning Triage', '08:00', 'daily', 'Check open tasks', NULL, 1, NULL, 1, 'old-job-id', NULL, 'eng-ops', NULL, NULL, 0, NULL, ?)`,
        "routine-1",
        now,
      );
      sql.exec(
        `INSERT INTO tock_tasks
           (id, title, description, status, channel_id, source, summary, due_at, created_at, updated_at, completed_at)
         VALUES (?, 'Ship W10', 'Complete docs FTS and ZIP backup', 'working', 'eng-ops', 'agent', 'In progress', NULL, ?, ?, NULL)`,
        "task-1",
        now - 1000,
        now,
      );
      sql.exec(
        `INSERT INTO tock_webhooks
           (id, name, secret_name, filter_script, channel_id, enabled, created_at, updated_at)
         VALUES (?, 'GitHub Releases', 'gh_webhook_secret', 'release-filter', 'eng-ops', 1, ?, ?)`,
        "hook-1",
        now - 1000,
        now,
      );
      const secRow = sql
        .exec<{ ciphertext_b64: string }>(`SELECT ciphertext_b64 FROM tock_secrets WHERE name = 'stripe_api_key'`)
        .one();
      const routineCount = Number(sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tock_routines`).one().n);
      return { secretCiphertext: String(secRow.ciphertext_b64), routineCount };
    });

    const exportRes = await SELF.fetch("https://kiko.local/api/export", {
      method: "GET",
      headers: { "x-kiko-owner": sourceOwner },
    });
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("content-type")).toBe("application/zip");
    expect(exportRes.headers.get("content-disposition")).toBe('attachment; filename="kiko-backup.zip"');

    const zipBytes = new Uint8Array(await exportRes.arrayBuffer());
    const unzipped = await unzipFiltered(zipBytes, { maxTotalBytes: 20 * 1024 * 1024 });
    const entryNames = Object.keys(unzipped).sort();

    expect(entryNames).toContain("manifest.json");
    expect(entryNames).toContain("memory/core.md");
    expect(entryNames).toContain("memory/items.jsonl");
    expect(entryNames).toContain("memory/channels/eng-ops.md");
    expect(entryNames).toContain("skills/release-check.md");
    expect(entryNames).toContain("workspace/notes/architecture.md");
    expect(entryNames).toContain("routines.json");
    expect(entryNames).toContain("tasks.json");
    expect(entryNames).toContain("webhooks.json");

    for (const [name, contentBytes] of Object.entries(unzipped)) {
      const contentStr = strFromU8(contentBytes);
      expect(name).not.toContain("secret");
      expect(contentStr).not.toContain(secretPlaintext);
      expect(contentStr).not.toContain(seededCounts.secretCiphertext);
      expect(contentStr).not.toContain("stripe_api_key");
    }

    const manifest = JSON.parse(strFromU8(unzipped["manifest.json"]!)) as {
      version: number;
      exportedAt: string;
      counts: Record<string, number>;
    };
    expect(manifest.version).toBe(1);
    expect(manifest.counts).toEqual({
      memoryItems: 1,
      channelMemories: 1,
      skills: 1,
      workspaceFiles: 1,
      routines: seededCounts.routineCount,
      tasks: 1,
      webhooks: 1,
    });

    const importRes = await SELF.fetch("https://kiko.local/api/import", {
      method: "POST",
      headers: {
        "x-kiko-owner": targetOwner,
        "content-type": "application/zip",
      },
      body: zipBytes,
    });
    expect(importRes.status).toBe(200);
    const importJson = (await importRes.json()) as { ok: boolean; restored: Record<string, number> };
    expect(importJson.ok).toBe(true);
    expect(importJson.restored).toEqual({
      coreMemory: 1,
      memoryItems: 1,
      channelMemories: 1,
      skills: 1,
      workspaceFiles: 1,
      routines: seededCounts.routineCount,
      tasks: 1,
      webhooks: 1,
      artifacts: 0,
    });

    const secondImportRes = await SELF.fetch("https://kiko.local/api/import", {
      method: "POST",
      headers: {
        "x-kiko-owner": targetOwner,
        "content-type": "application/zip",
      },
      body: zipBytes,
    });
    expect(secondImportRes.status).toBe(200);

    const verified = await runInDurableObject(dstStub, async (instance, state) => {
      const sql = state.storage.sql;
      const core = sql.exec<{ content: string }>(`SELECT content FROM tock_memory_core WHERE id = 1`).one();
      const channel = sql
        .exec<{ content: string }>(`SELECT content FROM tock_channel_memory WHERE channel_id = 'eng-ops'`)
        .one();
      const ftsHits = sql
        .exec<{ id: string }>(`SELECT id FROM tock_memory_fts WHERE tock_memory_fts MATCH 'fflate'`)
        .toArray();
      const wsFile = sql
        .exec<{ content: string }>(`SELECT content FROM tock_workspace_files WHERE path = '/workspace/notes/architecture.md'`)
        .one();
      const routine = sql
        .exec<{ name: string; schedule: string; scheduler_job_id: string | null }>(
          `SELECT name, schedule, scheduler_job_id FROM tock_routines WHERE id = 'routine-1'`,
        )
        .one();
      const task = sql
        .exec<{ title: string; status: string }>(`SELECT title, status FROM tock_tasks WHERE id = 'task-1'`)
        .one();
      const hook = sql
        .exec<{ name: string; secret_name: string }>(
          `SELECT name, secret_name FROM tock_webhooks WHERE id = 'hook-1'`,
        )
        .one();
      const secretsCount = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tock_secrets`).one();
      const skills = await instance.listSkills();
      return {
        coreContent: String(core.content),
        channelContent: String(channel.content),
        ftsHitIds: ftsHits.map((r) => String(r.id)),
        wsContent: String(wsFile.content),
        routineName: String(routine.name),
        routineSchedule: String(routine.schedule),
        routineJobId: routine.scheduler_job_id,
        taskTitle: String(task.title),
        taskStatus: String(task.status),
        hookName: String(hook.name),
        hookSecretName: String(hook.secret_name),
        secretsCount: Number(secretsCount.n),
        skills,
      };
    });

    expect(verified.coreContent).toContain("Owner prefers concise engineering updates.");
    expect(verified.channelContent).toContain("Deploy window is Tuesday 10:00 UTC.");
    expect(verified.ftsHitIds).toEqual(["mem-active-1"]);
    expect(verified.wsContent).toContain("Portable backup notes.");
    expect(verified.routineName).toBe("Morning Triage");
    expect(verified.routineSchedule).toBe("08:00");
    expect(verified.routineJobId).not.toBeNull();
    expect(verified.routineJobId).not.toBe("old-job-id");
    expect(verified.taskTitle).toBe("Ship W10");
    expect(verified.taskStatus).toBe("working");
    expect(verified.hookName).toBe("GitHub Releases");
    expect(verified.hookSecretName).toBe("gh_webhook_secret");
    expect(verified.secretsCount).toBe(0);
    expect(verified.skills.length).toBe(1);
    expect(verified.skills[0]!.name).toBe("release-check");
    expect(verified.skills[0]!.description).toBe("Verify release checklist");
    expect(verified.skills[0]!.bodyMd).toBe("# Release Check\nRun typecheck, lint, and tests.");
    expect(JSON.parse(verified.skills[0]!.filesJson)).toEqual({ "check.sh": "bun run check" });
  });

  it("fails loudly on corrupt ZIP, invalid manifest, and >10 MB payload", async () => {
    const owner = "w10-export-errors@test";

    const corruptRes = await SELF.fetch("https://kiko.local/api/import", {
      method: "POST",
      headers: { "x-kiko-owner": owner, "content-type": "application/zip" },
      body: strToU8("not-a-valid-zip-archive"),
    });
    expect(corruptRes.status).toBe(400);
    const corruptBody = (await corruptRes.json()) as { ok: boolean; error: string };
    expect(corruptBody.ok).toBe(false);
    expect(corruptBody.error).toContain("invalid_backup_zip");

    const badManifestZip = await zipEntries({ "manifest.json": JSON.stringify({ version: 99 }) });
    const badManifestRes = await SELF.fetch("https://kiko.local/api/import", {
      method: "POST",
      headers: { "x-kiko-owner": owner, "content-type": "application/zip" },
      body: badManifestZip,
    });
    expect(badManifestRes.status).toBe(400);
    const badManifestBody = (await badManifestRes.json()) as { ok: boolean; error: string };
    expect(badManifestBody.ok).toBe(false);
    expect(badManifestBody.error).toContain("invalid_backup_manifest");

    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;
    await runInDurableObject(stub, async (_instance, state) => {
      const noManifestZip = await zipEntries({ "memory/core.md": "orphan" });
      await expect(importPortableZip(state, noManifestZip)).rejects.toThrow(InvalidBackup);

      state.storage.sql.exec(
        `UPDATE tock_memory_core SET content = ?, updated_at = ? WHERE id = 1`,
        "untouched core",
        Date.now(),
      );
      const validManifest = JSON.stringify({
        version: 1,
        exportedAt: new Date().toISOString(),
        counts: {
          memoryItems: 0,
          channelMemories: 0,
          skills: 0,
          workspaceFiles: 0,
          routines: 0,
          tasks: 0,
          webhooks: 0,
        },
      });
      const partiallyCorruptZip = await zipEntries({
        "manifest.json": validManifest,
        "memory/core.md": "should not commit",
        "tasks.json": "{not-valid-json",
      });
      await expect(importPortableZip(state, partiallyCorruptZip)).rejects.toThrow(InvalidBackup);
      const coreAfterFail = state.storage.sql
        .exec<{ content: string }>(`SELECT content FROM tock_memory_core WHERE id = 1`)
        .one();
      expect(String(coreAfterFail.content)).toBe("untouched core");
    });

    const tooLargeRes = await SELF.fetch("https://kiko.local/api/import", {
      method: "POST",
      headers: {
        "x-kiko-owner": owner,
        "content-type": "application/zip",
        "content-length": String(11 * 1024 * 1024),
      },
      body: strToU8("tiny"),
    });
    expect(tooLargeRes.status).toBe(413);
  });

  it("caches extracted_json, supports deferBackground/getMetaWithLocator/searchWithMeta, guards zip bombs, and cleans stale revisions on restore", async () => {
    const bombBytes = await zipEntries({ "zeros.txt": new Uint8Array(2 * 1024 * 1024) });
    let caughtZipErr: unknown;
    try {
      await unzipFiltered(bombBytes, { maxTotalBytes: 20 * 1024 * 1024 });
    } catch (error) {
      caughtZipErr = error;
    }
    expect(isZipLimitError(caughtZipErr)).toBe(true);
    expect((caughtZipErr as { code?: string }).code).toBe("compression_ratio_exceeded");

    const owner = "w10-phase2-persistence@test";
    const stub = testEnv.TOCK_DO.get(testEnv.TOCK_DO.idFromName(owner)) as DurableObjectStub<TockDO>;

    await runInDurableObject(stub, async (_instance, state) => {
      let r2GetCalls = 0;
      const storedObjects = new Map<string, Uint8Array>();
      const fakeBucket = {
        async put(key: string, value: Uint8Array) {
          storedObjects.set(key, value.slice());
          return null;
        },
        async get(key: string) {
          r2GetCalls += 1;
          const data = storedObjects.get(key);
          if (!data) return null;
          return { async arrayBuffer() { return data.slice().buffer; } };
        },
        async delete(key: string) {
          storedObjects.delete(key);
        },
      } as unknown as R2Bucket;

      const r2Store = filesWith(state, fakeBucket);
      const largeContent = `deferred_marker_alpha ${"x".repeat(70 * 1024)}`;
      const deferredMeta = await r2Store.put("big.txt", "text/plain", strToU8(largeContent), "sess-p2");

      const hits = r2Store.searchWithMeta("deferred_marker_alpha");
      expect(hits).toHaveLength(1);
      expect(hits[0]!.meta.id).toBe(deferredMeta.id);
      expect(hits[0]!.meta.size).toBe(strToU8(largeContent).byteLength);

      const extracted = await r2Store.readExtracted(deferredMeta.id);
      expect(extracted?.text).toContain("deferred_marker_alpha");
      expect(r2GetCalls).toBe(0);

      const locator = r2Store.getMetaWithLocator(deferredMeta.id);
      expect(locator?.meta.id).toBe(deferredMeta.id);
      expect(locator?.r2Key).toContain(deferredMeta.id);

      const sqliteStore = filesWith(state);
      const localMeta = await sqliteStore.put("small.txt", "text/plain", strToU8("hello-sqlite"), "sess-p2", { kind: "text", text: "pre-extracted-token" });
      expect(strFromU8(sqliteStore.getSqliteBytes(localMeta.id)!)).toBe("hello-sqlite");
      expect(sqliteStore.searchWithMeta("pre-extracted-token")[0]?.meta.id).toBe(localMeta.id);

      // Verify restore updates task created_at and removes stale workspace revisions.
      const sql = state.storage.sql;
      sql.exec(
        `INSERT INTO tock_workspace_files (path, content, size, updated_at) VALUES ('/workspace/doc.md', 'old', 3, 100)`,
      );
      sql.exec(
        `INSERT INTO tock_workspace_revisions (path, patch, created_at) VALUES ('/workspace/doc.md', 'stale-patch', 100)`,
      );
      sql.exec(
        `INSERT INTO tock_tasks (id, title, description, status, channel_id, source, summary, due_at, created_at, updated_at, completed_at)
         VALUES ('t-restore', 'Old', '', 'proposed', NULL, 'agent', '', NULL, 9999, 9999, NULL)`,
      );
      const backupZip = await zipEntries({
        "manifest.json": JSON.stringify({
          version: 1,
          exportedAt: new Date().toISOString(),
          counts: {
            memoryItems: 0,
            channelMemories: 0,
            skills: 0,
            workspaceFiles: 1,
            routines: 0,
            tasks: 1,
            webhooks: 0,
          },
        }),
        "workspace/doc.md": "restored",
        "tasks.json": JSON.stringify([
          { id: "t-restore", title: "Restored", createdAt: 1234, updatedAt: 5678 },
        ]),
      });
      await importPortableZip(state, backupZip);

      const revCount = Number(
        sql
          .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tock_workspace_revisions WHERE path = '/workspace/doc.md'`)
          .one().n,
      );
      expect(revCount).toBe(0);
      const taskRow = sql
        .exec<{ created_at: number; title: string }>(`SELECT created_at, title FROM tock_tasks WHERE id = 't-restore'`)
        .one();
      expect(Number(taskRow.created_at)).toBe(1234);
      expect(String(taskRow.title)).toBe("Restored");
    });
  });
});
