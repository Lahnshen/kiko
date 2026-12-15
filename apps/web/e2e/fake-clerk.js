// A signed-in clerk-js stand-in for the E2E suite, served in place of clerk.browser.js. It carries just what
// @clerk/react reads: load(), status, listeners, the session's getToken() and the user. Never shipped.
;(() => {
  const userId = window.__fakeClerkUserId || "user_ret"
  const user = { id: userId, firstName: "Ret", username: null, fullName: "Ret User", primaryEmailAddress: { emailAddress: "ret@example.com" } }
  const session = { id: "sess_fake", status: "active", user, getToken: async () => "fake.jwt.token", lastActiveToken: { jwt: { claims: { sub: userId, sid: "sess_fake" } } } }
  const client = { sessions: [session], signedInSessions: [session], lastActiveSessionId: session.id, activeSessions: [session] }
  const listeners = new Set()
  const statusListeners = new Set()
  const emitted = { client, session, user, organization: null }
  const resources = () => emitted
  window.Clerk = {
    loaded: false,
    status: "loading",
    version: "6.50.1",
    sdkMetadata: undefined,
    instanceType: "production",
    frontendApi: "clerk.kiko.works",
    isStandardBrowser: true,
    client, session, user, organization: null,
    get __internal_lastEmittedResources() {
      return this.loaded ? resources() : undefined
    },
    async load() {
      this.loaded = true
      this.status = "ready"
      for (const listener of listeners) listener(resources())
      for (const listener of statusListeners) listener("ready")
    },
    addListener(listener) {
      listeners.add(listener)
      if (this.loaded) listener(resources())
      return () => listeners.delete(listener)
    },
    on(event, listener) {
      if (event === "status") {
        statusListeners.add(listener)
        listener(this.status)
      }
      return () => statusListeners.delete(listener)
    },
    off() {},
    __internal_updateProps() {},
    openSignIn() {},
    async signOut() {},
    async setActive() {},
    navigate() {},
    buildUrlWithAuth: (url) => url,
    telemetry: { record() {} },
  }
})()
