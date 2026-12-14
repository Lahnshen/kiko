import type { ScheduledTaskDraft } from "~/pages/scheduled/ScheduledTaskModal"

export type RoutineRunsBucket = "Every day" | "Every week" | "When something happens"

export interface RoutineTemplate {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly scheduleSummary: string
  readonly runsBucket: RoutineRunsBucket
  readonly apps: readonly { readonly slug: string; readonly name: string }[]
  readonly featured?: boolean
  readonly sampleLines: readonly string[]
  readonly draft: ScheduledTaskDraft
}

/**
 * Starter routine templates for Explore's Routines tab.
 * Read-only in Explore; clicking "Use this routine" opens ScheduledTaskModal pre-filled with `draft`.
 */
export const ROUTINE_TEMPLATES: readonly RoutineTemplate[] = [
  {
    id: "morning-brief",
    name: "Morning brief",
    description: "Pulls your calendar, urgent messages and open tasks into one calm note.",
    scheduleSummary: "Weekdays at 8:00 AM",
    runsBucket: "Every day",
    featured: true,
    apps: [
      { slug: "gmail", name: "Gmail" },
      { slug: "google-calendar", name: "Google Calendar" },
      { slug: "slack", name: "Slack" },
    ],
    sampleLines: [
      "Morning brief, Tuesday",
      "3 meetings today: Design review at 10:00, Sync with Maya at 1:30, Weekly ops at 4:00.",
      "2 messages waiting on you: Q3 budget approval in Gmail and deploy sign-off in #releases.",
      "Open focus: finalize Explore redesign checks before 3:00 PM.",
    ],
    draft: {
      name: "Morning brief",
      description: "Daily weekday summary of meetings, urgent messages and open priorities.",
      triggerKind: "schedule",
      frequency: "weekdays",
      time: "08:00",
      prompt:
        "Review today's calendar events, unread priority messages, and open tasks. Write a concise morning brief starting with today's schedule, then anything waiting on a reply, and top 3 priorities.",
      quietIfUnchanged: false,
    },
  },
  {
    id: "weekly-shipped",
    name: "Weekly shipped recap",
    description: "Summarises merged pull requests and closed issues for your Friday update.",
    scheduleSummary: "Fridays at 5:00 PM",
    runsBucket: "Every week",
    featured: true,
    apps: [
      { slug: "github", name: "GitHub" },
      { slug: "linear", name: "Linear" },
      { slug: "slack", name: "Slack" },
    ],
    sampleLines: [
      "Shipped this week, 14 PRs merged",
      "Explore redesign: four tabs, single Filter menu and strict source validation.",
      "Backend: SSRF checks on catalog sources, ETag 304 caching and real logos.",
      "Carried to next week: OAuth account switcher polish.",
    ],
    draft: {
      name: "Weekly shipped recap",
      description: "End-of-week changelog compiled from merged PRs and completed issues.",
      triggerKind: "schedule",
      frequency: "weekly",
      weekday: "FR",
      time: "17:00",
      prompt:
        "Collect pull requests merged and Linear issues completed since Monday. Group them by theme in 4 to 6 crisp bullets, highlighting user-visible changes and anything rolling into next week.",
      quietIfUnchanged: true,
    },
  },
  {
    id: "inbox-triage",
    name: "Inbox triage",
    description: "Groups unread mail into reply today, read later and low-priority noise.",
    scheduleSummary: "Every day at 9:00 AM",
    runsBucket: "Every day",
    apps: [{ slug: "gmail", name: "Gmail" }],
    sampleLines: [
      "Inbox triage, 18 unread messages",
      "Reply today (2): Enterprise renewal question from Acme, invoice confirmation from Finance.",
      "Read later (4): Engineering weekly notes, Cloudflare changelog, Stripe API updates.",
      "Safe to archive (12): Automated receipts and calendar accepts.",
    ],
    draft: {
      name: "Inbox triage",
      description: "Daily summary grouping unread email into reply, read later and archive.",
      triggerKind: "schedule",
      frequency: "daily",
      time: "09:00",
      prompt:
        "Scan unread messages from the last 24 hours and group them into Reply today, Read later, and Safe to archive. Never send or delete mail without asking.",
      quietIfUnchanged: true,
    },
  },
  {
    id: "deploy-failure-watch",
    name: "Failed deploy alert",
    description: "Checks build logs and links the offending commit when a deploy fails.",
    scheduleSummary: "When a Vercel deploy fails",
    runsBucket: "When something happens",
    featured: true,
    apps: [
      { slug: "vercel", name: "Vercel" },
      { slug: "github", name: "GitHub" },
      { slug: "sentry", name: "Sentry" },
    ],
    sampleLines: [
      "Production deploy failed on main (8f2a1c4)",
      "Build step failed in apps/web-react: TypeScript error in ConnectorDetailPage.tsx.",
      "Likely commit: 8f2a1c4 by Alex 6 minutes ago.",
      "No new Sentry spikes on the currently live build.",
    ],
    draft: {
      name: "Failed deploy alert",
      description: "Inspects failed deployment logs and identifies the likely commit.",
      triggerKind: "event",
      frequency: "interval",
      time: "09:00",
      intervalHours: "1",
      watchKind: "mcp",
      prompt:
        "When a deployment fails, fetch the failing build log, identify the exact error and commit that introduced it, and summarize the fastest rollback or fix.",
      quietIfUnchanged: true,
    },
  },
  {
    id: "pr-review-nudge",
    name: "Open PR check-in",
    description: "Flags pull requests waiting for review or stuck on failing CI checks.",
    scheduleSummary: "Weekdays at 11:00 AM",
    runsBucket: "Every day",
    apps: [
      { slug: "github", name: "GitHub" },
      { slug: "slack", name: "Slack" },
    ],
    sampleLines: [
      "3 pull requests need attention",
      "#412 Explore backend hardening: checks passed, waiting on 1 review (18h).",
      "#409 Worker edge caching: lint check failed on catalog-sources.ts.",
      "#405 Routine detail view: approved and ready to merge.",
    ],
    draft: {
      name: "Open PR check-in",
      description: "Weekday digest of pull requests waiting on reviews or failing CI.",
      triggerKind: "schedule",
      frequency: "weekdays",
      time: "11:00",
      prompt:
        "List open pull requests I authored or am requested to review. Call out failing checks, stale review requests over 12 hours, and PRs approved and ready to merge.",
      quietIfUnchanged: true,
    },
  },
  {
    id: "weekly-metrics",
    name: "Weekly product pulse",
    description: "Compares active users, error rate and revenue trends against last week.",
    scheduleSummary: "Mondays at 9:00 AM",
    runsBucket: "Every week",
    apps: [
      { slug: "posthog", name: "PostHog" },
      { slug: "stripe", name: "Stripe" },
      { slug: "sentry", name: "Sentry" },
    ],
    sampleLines: [
      "Weekly pulse, +11% weekly active users",
      "Retention: 64% week-over-week, up 3 points after onboarding cleanup.",
      "Revenue: $14.2k net new MRR, 1 failed renewal to follow up.",
      "Reliability: 0.04% error rate, top issue is MCP OAuth timeout on retry.",
    ],
    draft: {
      name: "Weekly product pulse",
      description: "Monday overview of product usage, revenue changes and top errors.",
      triggerKind: "schedule",
      frequency: "weekly",
      weekday: "MO",
      time: "09:00",
      prompt:
        "Pull the last 7 days of key metrics from PostHog, Stripe and Sentry and compare against the prior week. Highlight meaningful changes and anomalies in 4 short lines.",
      quietIfUnchanged: false,
    },
  },
]
