#!/usr/bin/env bun
/**
 * CLI audit gate for Tock package completeness invariants.
 * Usage: bun run packages:audit [--json] [--no-enforce-slot-mounts] [--no-enforce-rpc-gates]
 */
import { join } from "node:path"
import { auditPackageCompleteness, formatPackageAuditReport } from "../packages/lint/package-audit"

const args = new Set(process.argv.slice(2))
const repoRoot = join(import.meta.dir, "..")

const report = auditPackageCompleteness(repoRoot, {
  enforceSlotMounts: !args.has("--no-enforce-slot-mounts"),
  enforceRpcGates: !args.has("--no-enforce-rpc-gates"),
})

if (args.has("--json")) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(formatPackageAuditReport(report))
}

process.exit(report.ok ? 0 : 1)
