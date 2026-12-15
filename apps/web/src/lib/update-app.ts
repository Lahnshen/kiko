import { reloadPage } from "~/lib/reload"
export async function updateApp(): Promise<void> {
  const registration = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => undefined) : undefined
  await registration?.update().catch(() => undefined)
  reloadPage("app-updated")
}
