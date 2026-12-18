/**
 * Whole sentences for every Kiko tool, one per lifecycle status, the way t3code's t3ToolSentences keys a row's
 * sentence by status (`{status, select, inProgress {…} completed {…} failed {…} declined {…} stopped {…}}`).
 * A part in [brackets] holds the call's object and drops out when the call has none, so "Searched memory[ for {object}]"
 * reads "Searched memory for rain" or "Searched memory".
 */
export type ToolStatus = "inProgress" | "completed" | "failed" | "declined" | "stopped"

/** What a step does, so a row reads as a sentence. */
export type Kind = "think" | "read" | "search" | "run" | "write" | "ask" | "split" | "connect" | "msg" | "browse" | "memory" | "app" | "schedule"

/** t3code's tool-group actions: what a group summary counts a call as. */
export type ToolGroupAction = "read" | "edit" | "command" | "search" | "browse" | "other"

export interface ToolSentence {
  readonly kind: Kind
  readonly action: ToolGroupAction
  readonly status: Readonly<Record<ToolStatus, string>>
  /** The call's object, from its own arguments. */
  readonly object?: (args: Readonly<Record<string, unknown>>) => string | undefined
  /** A group's clause for n calls of this tool ("Read 3 files"); one call uses its completed sentence. */
  readonly counted?: (n: number) => string
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
const host = (value: unknown) => {
  const url = text(value)
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    return parsed.host.replace(/^www\./, "") + parsed.pathname.replace(/\/$/, "")
  } catch {
    return url
  }
}

/** One status table from the three forms a tool's sentence takes: what it is doing, what it did, and its gerund for "Couldn't finish …" and "Stopped …". */
const say = (inProgress: string, completed: string, gerund: string): Record<ToolStatus, string> => ({
  inProgress,
  completed,
  failed: `Couldn't finish ${gerund}`,
  declined: `Declined ${gerund}`,
  stopped: `Stopped ${gerund}`,
})

export const TOOL_SENTENCES: Readonly<Record<string, ToolSentence>> = {
  request_secret: { kind: "ask", action: "other", status: { inProgress: "Waiting for a secret", completed: "Got[ {object}]", failed: "Couldn't get the secret", declined: "You didn't share it", stopped: "Stopped waiting for the secret" }, object: (args) => text(args.label) ?? text(args.name) },
  request_feedback: { kind: "ask", action: "other", status: { inProgress: "Waiting for your feedback", completed: "Asked for feedback", failed: "Couldn't ask for feedback", declined: "You skipped it", stopped: "Stopped waiting for feedback" }, object: (args) => text(args.question) },
  show_visual: { kind: "write", action: "other", status: { inProgress: "Building a visual", completed: "Showed[ {object}]", failed: "Fixing the visual", declined: "Visual declined", stopped: "Stopped building the visual" }, object: (args) => text(args.title) },
  update_visual: { kind: "write", action: "edit", status: { inProgress: "Updating visual", completed: "Updated[ {object}]", failed: "Couldn't update the visual", declined: "Update declined", stopped: "Stopped updating the visual" }, object: (args) => text(args.title) ?? text(args.id) },
  show_surface: { kind: "write", action: "other", status: { inProgress: "Building a card", completed: "Showed[ {object}]", failed: "Fixing the card", declined: "Card declined", stopped: "Stopped building the card" }, object: (args) => text(args.title) },
  update_surface: { kind: "write", action: "edit", status: { inProgress: "Updating a card", completed: "Updated[ {object}]", failed: "Couldn't update the card", declined: "Update declined", stopped: "Stopped updating the card" }, object: (args) => text(args.title) ?? text(args.id) },
  html_preview: { kind: "read", action: "read", status: say("Checking visual[ {object}]", "Checked visual[ {object}]", "checking visual"), object: (args) => text(args.path), counted: (n) => `Checked visual ${n} times` },
  html_render: { kind: "write", action: "other", status: { inProgress: "Drawing a visual", completed: "Drew[ {object}]", failed: "Redrawing the visual", declined: "Visual declined", stopped: "Stopped the visual" }, object: (args) => text(args.title) },
  render_html: { kind: "write", action: "other", status: { inProgress: "Drawing a visual", completed: "Drew[ {object}]", failed: "Redrawing the visual", declined: "Visual declined", stopped: "Stopped the visual" }, object: (args) => text(args.title) },
  slate_discover: { kind: "read", action: "read", status: say("Reading Slate guide[ ({object})]", "Read Slate guide[ ({object})]", "reading the Slate guide"), object: (args) => text(args.topic), counted: (n) => `Read ${n} Slate guides` },
  slate_publish: { kind: "write", action: "edit", status: say("Publishing[ {object}]", "Published[ {object}]", "publishing the app"), object: (args) => text(args.title) ?? text(args.slug), counted: (n) => `Published ${n} app versions` },
  slate_read: { kind: "read", action: "read", status: say("Reading app[ {object}]", "Read app[ {object}]", "reading the app"), object: (args) => text(args.file) ?? text(args.idOrSlug), counted: (n) => `Read ${n} app files` },
  slate_manage: { kind: "app", action: "other", status: say("Managing apps[ ({object})]", "Updated apps[ ({object})]", "managing apps"), object: (args) => text(args.action) },
  slate_verify: { kind: "run", action: "command", status: say("Verifying[ {object}]", "Verified[ {object}]", "verifying the app"), object: (args) => text(args.idOrSlug) },
  slate_logs: { kind: "read", action: "read", status: say("Checking app logs[ ({object})]", "Checked app logs[ ({object})]", "checking app logs"), object: (args) => text(args.idOrSlug) },
  propose_plan: { kind: "write", action: "other", status: { inProgress: "Writing a plan", completed: "Proposed a plan[ {object}]", failed: "Couldn't show the plan", declined: "Plan declined", stopped: "Stopped the plan" }, object: (args) => text(args.title) },
  draft_message: { kind: "write", action: "other", status: { inProgress: "Drafting a message", completed: "Drafted[ {object}]", failed: "Couldn't draft the message", declined: "Draft declined", stopped: "Stopped drafting" }, object: (args) => text(args.subject) ?? text(args.to) },
  ask_owner: { kind: "ask", action: "other", status: { inProgress: "Waiting on you", completed: "Asked you[ {object}]", failed: "Couldn't ask you", declined: "You declined", stopped: "Stopped waiting on you" }, object: (args) => text(args.question) },
  memory_search: { kind: "memory", action: "search", status: say("Searching memory[ for {object}]", "Searched memory[ for {object}]", "searching memory"), object: (args) => text(args.query), counted: (n) => `Searched memory ${n} times` },
  memory_manage: { kind: "memory", action: "edit", status: say("Managing memory[ ({object})]", "Managed memory[ ({object})]", "managing memory"), object: (args) => text(args.action) },
  task_list: { kind: "read", action: "read", status: say("Checking tasks", "Checked tasks", "checking tasks") },
  task_write: { kind: "write", action: "edit", status: say("Updating a task[ ({object})]", "Updated a task[ ({object})]", "updating a task"), object: (args) => text(args.title) ?? text(args.action) },
  codemode: { kind: "run", action: "command", status: say("Running code", "Ran code", "running code"), counted: (n) => `Ran code ${n} times` },
  http_request: { kind: "browse", action: "browse", status: say("Fetching[ {object}]", "Fetched[ {object}]", "fetching"), object: (args) => host(args.url), counted: (n) => `Fetched ${n} pages` },
  download_url: { kind: "browse", action: "browse", status: say("Downloading[ {object}]", "Downloaded[ {object}]", "downloading"), object: (args) => host(args.url), counted: (n) => `Downloaded ${n} files` },
  file_read: { kind: "read", action: "read", status: say("Reading[ {object}]", "Read[ {object}]", "reading a file"), object: (args) => text(args.path) ?? text(args.id), counted: (n) => `Read ${n} files` },
  skill_read: { kind: "read", action: "read", status: say("Reading a skill", "Read the skill[ {object}]", "reading a skill"), object: (args) => text(args.name), counted: (n) => `Read ${n} skills` },
  file_write: { kind: "write", action: "edit", status: say("Writing[ {object}]", "Wrote[ {object}]", "writing"), object: (args) => text(args.path) ?? text(args.name), counted: (n) => `Wrote ${n} files` },
  spawn_subagent: { kind: "split", action: "other", status: say("Starting a helper", "Started a helper[ for {object}]", "starting a helper"), object: (args) => text(args.task), counted: (n) => `Started ${n} helpers` },
  cancel_subagent: { kind: "split", action: "other", status: say("Cancelling a helper", "Cancelled helper[ {object}]", "cancelling a helper"), object: (args) => text(args.taskId) },
  schedule_followup: { kind: "schedule", action: "other", status: say("Scheduling a follow-up", "Scheduled a follow-up[ {object}]", "scheduling a follow-up"), object: (args) => text(args.note) },
  routine_upsert: { kind: "schedule", action: "edit", status: say("Setting up a routine", "Set up the routine[ {object}]", "setting up a routine"), object: (args) => text(args.name) ?? text(args.action) },
  channel: { kind: "msg", action: "other", status: say("Managing channels[ ({object})]", "Managed channels[ ({object})]", "managing channels"), object: (args) => text(args.title) ?? text(args.action) },
  read_history: { kind: "read", action: "read", status: say("Reading history[ for {object}]", "Read history[ for {object}]", "reading history"), object: (args) => text(args.query) ?? text(args.channelId) },
  send_email: { kind: "msg", action: "other", status: say("Sending email[ to {object}]", "Sent email[ to {object}]", "sending email"), object: (args) => text(args.to) ?? text(args.subject) },
  pipeline: { kind: "run", action: "command", status: say("Running pipeline[ ({object})]", "Ran pipeline[ ({object})]", "running a pipeline"), object: (args) => text(args.action) },
  notify_owner: { kind: "msg", action: "other", status: say("Sending you a note", "Sent you[ {object}]", "sending you a note"), object: (args) => text(args.title) },
  react: { kind: "msg", action: "other", status: say("Reacting", "Reacted[ {object}]", "reacting"), object: (args) => text(args.emoji) },
  mcp_call: { kind: "app", action: "other", status: say("Using[ {object}]", "Used[ {object}]", "using an app"), object: (args) => text(args.server) ?? text(args.tool), counted: (n) => `Used apps ${n} times` },
  mcp_discover: { kind: "connect", action: "other", status: say("Looking at[ {object}]", "Looked at[ {object}]", "looking at apps"), object: (args) => text(args.server) ?? "apps" },
  connect_mcp: { kind: "connect", action: "other", status: { inProgress: "Connecting[ {object}]", completed: "Connected[ {object}]", failed: "Couldn't connect[ {object}]", declined: "You cancelled connecting[ {object}]", stopped: "Stopped connecting[ {object}]" }, object: (args) => text(args.name) ?? text(args.composioToolkit) ?? text(args.server) ?? host(args.url) },
  backend_discover: { kind: "read", action: "read", status: say("Checking backend capabilities[ ({object})]", "Checked backend capabilities[ ({object})]", "checking backend capabilities"), object: (args) => text(args.domain) ?? text(args.query) },
  backend_call: { kind: "run", action: "other", status: { inProgress: "Running[ {object}]", completed: "Ran[ {object}]", failed: "Couldn't run[ {object}]", declined: "You declined[ {object}]", stopped: "Stopped[ {object}]" }, object: (args) => text(args.method), counted: (n) => `Ran ${n} backend actions` },
  webhook: { kind: "connect", action: "other", status: say("Managing webhooks[ ({object})]", "Managed webhooks[ ({object})]", "managing webhooks"), object: (args) => text(args.id) ?? text(args.name) ?? text(args.action) },
  computer_run: {
    kind: "run",
    action: "command",
    status: {
      ...say("Running[ {object}] on your computer", "Ran[ {object}] on your computer", "running a command on your computer"),
      declined: "You declined[ {object}]",
    },
    object: (args) => {
      const line = text(args.command)?.split(/\r?\n/, 1)[0]?.trim();
      if (!line) return undefined;
      return line.length > 60 ? `${line.slice(0, 59)}…` : line;
    },
    counted: (n) => `Ran ${n} commands on your computer`,
  },
  computer_read_file: { kind: "read", action: "read", status: say("Reading[ {object}] on your computer", "Read[ {object}] on your computer", "reading a file on your computer"), object: (args) => text(args.path), counted: (n) => `Read ${n} files on your computer` },
  computer_list_files: { kind: "read", action: "read", status: say("Listing[ {object}] on your computer", "Listed[ {object}] on your computer", "listing folders on your computer"), object: (args) => text(args.path), counted: (n) => `Listed ${n} folders on your computer` },
  computer_write_file: { kind: "write", action: "edit", status: say("Writing[ {object}] on your computer", "Wrote[ {object}] on your computer", "writing a file on your computer"), object: (args) => text(args.path), counted: (n) => `Wrote ${n} files on your computer` },
  computer_save_to_kiko: { kind: "write", action: "other", status: say("Saving[ {object}] to Kiko files", "Saved[ {object}] to Kiko files", "saving a file to Kiko files"), object: (args) => text(args.path) },
  computer_save_from_kiko: { kind: "write", action: "other", status: say("Copying[ {object}] to your computer", "Copied[ {object}] to your computer", "copying a file to your computer"), object: (args) => text(args.file) },
}

/** Fill a sentence's [optional {object}] part, or drop it when there is no object. */
export function fillSentence(template: string, object: string | undefined): string {
  return template.replace(/\[([^\]]*)\]/g, (_, part: string) => (object ? part.replace("{object}", object) : "")).trim()
}
