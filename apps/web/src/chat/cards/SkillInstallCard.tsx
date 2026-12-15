import { SparklesIcon } from "@hugeicons/core-free-icons"
import { AppIcon } from "~/components/ui/huge-icon"
import { memo } from "react"

export interface SkillInstallCardProps {
  readonly name: string
  readonly description?: string
  readonly channels?: readonly string[]
}

/**
 * 1:1 React port of `apps/web/src/chat/cards/skill-install-card.tsx`.
 */
export const SkillInstallCard = memo(function SkillInstallCard({
  name,
  description,
  channels,
}: SkillInstallCardProps) {
  return (
    <section className="flex w-full max-w-190 min-w-0 flex-col gap-1.5 overflow-x-clip rounded-xl bg-surface-panel p-3.5 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <AppIcon icon={SparklesIcon} className="size-4 shrink-0 text-accent" aria-hidden="true" />
          <span className="truncate font-mono text-body font-medium text-primary">/{name}</span>
        </div>
        <span className="rounded-md bg-tint-green px-1.5 py-0.5 text-caption font-medium text-success">
          Saved skill
        </span>
      </div>
      {description ? <p className="text-caption text-secondary">{description}</p> : null}
      {channels && channels.length > 0 ? (
        <span className="text-caption text-secondary">Available in {channels.join(", ")}</span>
      ) : null}
    </section>
  )
})
