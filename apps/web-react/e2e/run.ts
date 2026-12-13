/**
 * Failure-mode E2E suite: drives the built app through the local control-plane Worker as if it were app.kiko.works.
 *   node apps/web-react/e2e/run.ts --origin http://localhost:8801 [scenario-name ...]
 * Exits 1 when any selected scenario fails.
 */
import { closeAll, makeEnv, type Scenario } from "./harness.ts"
import { openUIStreaming } from "./openui.ts"
import { atomQueries, composerSend, dialogFreshOnOpen, expandToolOutput, fileTabKeepsEditMode, loadOlderHistory, newChatId, scenarios as stackScenarios, sidebarDragAndDrop, threadSwitchResetsDisclosure } from "./scenarios.ts"

const args = process.argv.slice(2)
const originAt = args.indexOf("--origin")
const origin = originAt >= 0 ? args[originAt + 1]! : "http://localhost:8801"
const names = args.filter((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--origin")
// A dist directory (file:<dir>) is a fixture build with a fake backend; the stack scenarios need the real Worker.
const scenarios = origin.startsWith("file:") ? [openUIStreaming, sidebarDragAndDrop, loadOlderHistory, expandToolOutput, atomQueries, dialogFreshOnOpen, newChatId, composerSend, threadSwitchResetsDisclosure, fileTabKeepsEditMode] : stackScenarios
const selected: Scenario[] = names.length ? scenarios.filter((scenario) => names.includes(scenario.name)) : scenarios

const env = await makeEnv(origin)
let failed = 0
for (const scenario of selected) {
  const started = Date.now()
  try {
    await scenario.run(env)
    console.log(`PASS ${scenario.name} (${Date.now() - started} ms) [${scenario.covers}]`)
  } catch (error) {
    failed++
    console.log(`FAIL ${scenario.name} (${Date.now() - started} ms) [${scenario.covers}]\n     ${error instanceof Error ? error.message : String(error)}`)
  }
}
await closeAll()
console.log(`${selected.length - failed}/${selected.length} passed against ${origin}`)
process.exit(failed > 0 ? 1 : 0)
