import { useState } from "react"
import { cn } from "~/lib/utils"

/**
 * Maps pi-ai provider IDs to their canonical logo slug on https://models.dev/logos/<slug>.svg.
 */
const MODELS_DEV_LOGO_SLUG: Readonly<Record<string, string>> = {
  "openai-codex": "openai",
  "openai-responses": "openai",
  "azure-openai-responses": "azure",
  "google-gemini-cli": "google",
  "google-antigravity": "google",
  "google-vertex": "google-vertex",
  "amazon-bedrock": "amazon-bedrock",
  "cloudflare-workers-ai": "cloudflare-workers-ai",
  "cloudflare-ai-gateway": "cloudflare-ai-gateway",
  "github-copilot": "github-copilot",
  "opencode-go": "opencode",
  "kimi-coding": "moonshotai",
  "minimax-cn": "minimax",
  "zai-coding-plan": "zai",
}

function modelsDevLogoUrl(providerId: string): string {
  const key = providerId.trim().toLowerCase()
  const slug = MODELS_DEV_LOGO_SLUG[key] ?? key
  return `https://models.dev/logos/${encodeURIComponent(slug)}.svg`
}

export interface ProviderLogoProps {
  readonly providerId: string
  readonly label?: string
  readonly size?: number
  readonly className?: string
}

/**
 * Crisp monochrome provider logo from models.dev with a clean monogram fallback.
 */
export function ProviderLogo({ providerId, label, size = 18, className }: ProviderLogoProps) {
  const [failed, setFailed] = useState(false)
  const letter = (label || providerId || "?").trim().charAt(0).toUpperCase() || "?"

  if (failed || !providerId.trim()) {
    return (
      <span
        style={{ width: size, height: size }}
        className={cn(
          "inline-grid shrink-0 place-items-center rounded-[var(--yk-radius-control)] bg-fill-control text-3xs font-medium text-secondary",
          className,
        )}
        aria-hidden="true"
      >
        {letter}
      </span>
    )
  }

  return (
    <img
      src={modelsDevLogoUrl(providerId)}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      style={{ width: size, height: size }}
      className={cn("shrink-0 object-contain brightness-0 invert opacity-90", className)}
    />
  )
}
