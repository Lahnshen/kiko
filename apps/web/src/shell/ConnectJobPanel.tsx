import { useAtomRefresh, useAtomValue } from "@effect/atom-react"
import type { ConnectJob } from "@kiko/protocol"
import * as AsyncResult from "effect/reactivity/AsyncResult"
import { useEffect, useState } from "react"
import { chooseConnectAccount, connectJobAtom, retryConnectJob } from "~/backend/connect-job"

const STEPS: ReadonlyArray<readonly [ConnectJob["state"], string]> = [
  ["exchanging", "Connecting your Cloudflare account"],
  ["uploading", "Uploading your private backend"],
  ["enabling_route", "Turning on its workers.dev address"],
  ["verifying_reachability", "Checking it answers"],
]

function stepDetail(job: ConnectJob): string | null {
  if (job.step === "dns_pending")
    return "Cloudflare is publishing its address (DNS). For a new account this can take a few minutes; you can close this tab and come back."
  if (job.step === "health_pending") return "Waiting for your backend's first answer."
  return null
}

const buttonClass =
  "inline-flex h-10 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 text-body font-medium text-white transition-colors duration-base [background:var(--yk-btn-primary)] hover:[background:var(--yk-btn-primary-hover)] disabled:cursor-default disabled:opacity-45"

/** The connect job's progress, account choice and failure with a resumable retry (C5). */
export function ConnectJobPanel({
  jobId,
  onDone,
  onStartOver,
}: {
  readonly jobId: string
  readonly onDone: () => void
  readonly onStartOver: () => void
}) {
  const atom = connectJobAtom(jobId)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const [acting, setActing] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const job = AsyncResult.isSuccess(result) ? result.value : null
  const done = job?.state === "done"

  // oxlint-disable-next-line kiko-web/no-unreasoned-state-sync -- the connect job finishing in the control plane is the external event that moves onboarding on
  useEffect(() => {
    if (done) onDone()
  }, [done, onDone])

  const act = (action: () => Promise<void>) => {
    setActing(true)
    setActionError(null)
    void action()
      .then(refresh)
      .catch((err: unknown) => setActionError(err instanceof Error ? err.message : "That didn't go through. Try again."))
      .finally(() => setActing(false))
  }

  if (AsyncResult.isFailure(result) && !job)
    return (
      <div role="alert" className="flex flex-col gap-2.5">
        <span className="text-footnote font-medium text-primary">Couldn't check on your backend's setup</span>
        <span className="text-caption text-secondary">The control plane didn't answer. Your setup keeps running on Cloudflare.</span>
        <button type="button" className={buttonClass} onClick={refresh}>
          Check again
        </button>
      </div>
    )

  if (job?.state === "choose_account")
    return (
      <div className="flex flex-col gap-2">
        <span className="text-caption text-muted">Choose a Cloudflare account</span>
        <div className="-mx-2.5 flex max-h-[40dvh] flex-col gap-0.5 overflow-y-auto">
          {(job.accounts ?? []).map((account) => (
            <button
              key={account.id}
              type="button"
              disabled={acting}
              onClick={() => act(() => chooseConnectAccount(jobId, account.id))}
              className="flex min-h-12 w-full cursor-pointer items-center justify-between rounded-[var(--yk-radius-card)] border-0 bg-transparent px-2.5 text-left transition-colors duration-base hover:bg-hover"
            >
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-body font-medium text-primary">{account.name}</span>
                <span className="text-caption text-muted">{account.existingWorker ? "Existing Yuki worker found" : "New private backend"}</span>
              </div>
              <span className="text-caption text-secondary">Select</span>
            </button>
          ))}
        </div>
        {actionError && <span className="text-caption text-secondary">{actionError}</span>}
      </div>
    )

  if (job?.state === "failed")
    return (
      <div role="alert" className="flex flex-col gap-2.5">
        <span className="text-footnote font-medium text-primary">
          {job.error?.fault === "user" ? "Cloudflare needs something from you" : "Setting up your backend stopped"}
        </span>
        <span className="text-caption text-secondary">{job.error?.message ?? "The last step failed."}</span>
        <button type="button" className={buttonClass} disabled={acting} onClick={() => act(() => retryConnectJob(jobId))}>
          {acting ? "Retrying…" : "Retry from where it stopped"}
        </button>
        <button
          type="button"
          onClick={onStartOver}
          className="inline-flex h-8 w-full cursor-pointer items-center justify-center rounded-[var(--yk-radius-pill)] border-0 bg-transparent text-footnote font-medium text-primary transition-colors duration-base hover:bg-hover"
        >
          Start over
        </button>
        {actionError && <span className="text-caption text-secondary">{actionError}</span>}
      </div>
    )

  const current = job ? STEPS.findIndex(([state]) => state === job.state) : 0
  const detail = job ? stepDetail(job) : null
  return (
    <div role="status" className="flex flex-col gap-2">
      <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
        {STEPS.map(([state, label], index) => (
          <li key={state} className="flex items-center gap-2.5 text-footnote">
            <span
              className={
                index < current || done
                  ? "size-2 shrink-0 rounded-full bg-[var(--yk-green)]"
                  : index === current
                    ? "size-2 shrink-0 rounded-full [background:var(--yk-btn-primary)]"
                    : "size-2 shrink-0 rounded-full bg-control"
              }
            />
            <span className={index <= current ? "text-primary" : "text-muted"}>{label}</span>
          </li>
        ))}
      </ol>
      {detail && <span className="text-caption text-secondary">{detail}</span>}
    </div>
  )
}
