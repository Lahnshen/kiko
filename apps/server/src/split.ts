import { DurableObject } from "cloudflare:workers";
import type { TockDO as Owner } from "./do/index.js";
import type { TockActorDO as ActorOwner } from "./do/TockActorDO.js";
import type { Env } from "./env.js";

export { default, TockAgentWorkflow } from "./index.js";

// Loading the owner runtime on every edge isolate also charges health checks, preflights
// and rejected requests for the entire agent graph. Load it once per object instead.
// The input gate keeps the first RPC, alarm or hibernated socket event behind construction.
export class TockDO extends DurableObject<Env> implements Pick<Owner, PublicRpc> {
  #owner!: Owner;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const module = await import("./do/index.js");
      this.#owner = new module.TockDO(ctx, env);
    });
  }

  override alarm() { return this.#owner.lifecycle.alarm(); }
  override fetch(...args: Parameters<Owner["fetch"]>) { return this.#owner.fetch(...args); }
  override webSocketMessage(...args: Parameters<Owner["webSocketMessage"]>) { return this.#owner.webSocketMessage(...args); }
  override webSocketClose(...args: Parameters<Owner["webSocketClose"]>) { return this.#owner.webSocketClose(...args); }
  override webSocketError(...args: Parameters<Owner["webSocketError"]>) { return this.#owner.webSocketError(...args); }
  request(...args: Parameters<Owner["request"]>) { return this.#owner.request(...args); }
  answerAsk(...args: Parameters<Owner["answerAsk"]>) { return this.#owner.answerAsk(...args); }
  listSessions(...args: Parameters<Owner["listSessions"]>) { return this.#owner.listSessions(...args); }
  listAvailableModels(...args: Parameters<Owner["listAvailableModels"]>) { return this.#owner.listAvailableModels(...args); }
  refreshModels(...args: Parameters<Owner["refreshModels"]>) { return this.#owner.refreshModels(...args); }
  listProviders(...args: Parameters<Owner["listProviders"]>) { return this.#owner.listProviders(...args); }
  setProviderCredential(...args: Parameters<Owner["setProviderCredential"]>) { return this.#owner.setProviderCredential(...args); }
  deleteProviderCredential(...args: Parameters<Owner["deleteProviderCredential"]>) { return this.#owner.deleteProviderCredential(...args); }
  configureSession(...args: Parameters<Owner["configureSession"]>) { return this.#owner.configureSession(...args); }
  getHealth(...args: Parameters<Owner["getHealth"]>) { return this.#owner.getHealth(...args); }
  updateSettings(...args: Parameters<Owner["updateSettings"]>) { return this.#owner.updateSettings(...args); }
  setSecret(...args: Parameters<Owner["setSecret"]>) { return this.#owner.setSecret(...args); }
  listSecrets(...args: Parameters<Owner["listSecrets"]>) { return this.#owner.listSecrets(...args); }
  uploadFile(...args: Parameters<Owner["uploadFile"]>) { return this.#owner.uploadFile(...args); }
  getFile(...args: Parameters<Owner["getFile"]>) { return this.#owner.getFile(...args); }
  getFileMetaOrInline(...args: Parameters<Owner["getFileMetaOrInline"]>) { return this.#owner.getFileMetaOrInline(...args); }
  registerR2File(...args: Parameters<Owner["registerR2File"]>) { return this.#owner.registerR2File(...args); }
  extractFile(...args: Parameters<Owner["extractFile"]>) { return this.#owner.extractFile(...args); }
  listFiles(...args: Parameters<Owner["listFiles"]>) { return this.#owner.listFiles(...args); }
  searchFiles(...args: Parameters<Owner["searchFiles"]>) { return this.#owner.searchFiles(...args); }
  renderHtmlVisual(...args: Parameters<Owner["renderHtmlVisual"]>) { return this.#owner.renderHtmlVisual(...args); }
  renderSharedHtmlVisual(...args: Parameters<Owner["renderSharedHtmlVisual"]>) { return this.#owner.renderSharedHtmlVisual(...args); }
  exportBackup(...args: Parameters<Owner["exportBackup"]>) { return this.#owner.exportBackup(...args); }
  importBackup(...args: Parameters<Owner["importBackup"]>) { return this.#owner.importBackup(...args); }
  upsertSkill(...args: Parameters<Owner["upsertSkill"]>) { return this.#owner.upsertSkill(...args); }
  listSkills(...args: Parameters<Owner["listSkills"]>) { return this.#owner.listSkills(...args); }
  indexMcpTools(...args: Parameters<Owner["indexMcpTools"]>) { return this.#owner.indexMcpTools(...args); }
  searchMcpTools(...args: Parameters<Owner["searchMcpTools"]>) { return this.#owner.searchMcpTools(...args); }
  triggerRoutineNow(...args: Parameters<Owner["triggerRoutineNow"]>) { return this.#owner.triggerRoutineNow(...args); }
  upsertWebhook(...args: Parameters<Owner["upsertWebhook"]>) { return this.#owner.upsertWebhook(...args); }
  listWebhooks(...args: Parameters<Owner["listWebhooks"]>) { return this.#owner.listWebhooks(...args); }
  deleteWebhook(...args: Parameters<Owner["deleteWebhook"]>) { return this.#owner.deleteWebhook(...args); }
  listWebhookErrors(...args: Parameters<Owner["listWebhookErrors"]>) { return this.#owner.listWebhookErrors(...args); }
  enqueueWebhook(...args: Parameters<Owner["enqueueWebhook"]>) { return this.#owner.enqueueWebhook(...args); }
  handleEmail(...args: Parameters<Owner["handleEmail"]>) { return this.#owner.handleEmail(...args); }
  resumePipeline(...args: Parameters<Owner["resumePipeline"]>) { return this.#owner.resumePipeline(...args); }
  scheduleFollowup(...args: Parameters<Owner["scheduleFollowup"]>) { return this.#owner.scheduleFollowup(...args); }
  listFollowups(...args: Parameters<Owner["listFollowups"]>) { return this.#owner.listFollowups(...args); }
  cancelFollowup(...args: Parameters<Owner["cancelFollowup"]>) { return this.#owner.cancelFollowup(...args); }
  oauthRegisterClient(...args: Parameters<Owner["oauthRegisterClient"]>) { return this.#owner.oauthRegisterClient(...args); }
  oauthGetClient(...args: Parameters<Owner["oauthGetClient"]>) { return this.#owner.oauthGetClient(...args); }
  oauthIssueCode(...args: Parameters<Owner["oauthIssueCode"]>) { return this.#owner.oauthIssueCode(...args); }
  oauthExchangeCode(...args: Parameters<Owner["oauthExchangeCode"]>) { return this.#owner.oauthExchangeCode(...args); }
  oauthVerifyToken(...args: Parameters<Owner["oauthVerifyToken"]>) { return this.#owner.oauthVerifyToken(...args); }
  oauthListGrants(...args: Parameters<Owner["oauthListGrants"]>) { return this.#owner.oauthListGrants(...args); }
  oauthRevokeGrant(...args: Parameters<Owner["oauthRevokeGrant"]>) { return this.#owner.oauthRevokeGrant(...args); }
  searchMemory(...args: Parameters<Owner["searchMemory"]>) { return this.#owner.searchMemory(...args); }
  listChannelsForMcp(...args: Parameters<Owner["listChannelsForMcp"]>) { return this.#owner.listChannelsForMcp(...args); }
  readWorkspaceFile(...args: Parameters<Owner["readWorkspaceFile"]>) { return this.#owner.readWorkspaceFile(...args); }
  readWorkspaceEntry(...args: Parameters<Owner["readWorkspaceEntry"]>) { return this.#owner.readWorkspaceEntry(...args); }
  renderAutoContext(...args: Parameters<Owner["renderAutoContext"]>) { return this.#owner.renderAutoContext(...args); }
  listMemoryRevisions(...args: Parameters<Owner["listMemoryRevisions"]>) { return this.#owner.listMemoryRevisions(...args); }
  restoreMemoryRevision(...args: Parameters<Owner["restoreMemoryRevision"]>) { return this.#owner.restoreMemoryRevision(...args); }
  sendChannelMessageForMcp(...args: Parameters<Owner["sendChannelMessageForMcp"]>) { return this.#owner.sendChannelMessageForMcp(...args); }
  chatPrompt(...args: Parameters<Owner["chatPrompt"]>) { return this.#owner.chatPrompt(...args); }
  getPackageFile(...args: Parameters<Owner["getPackageFile"]>) { return this.#owner.getPackageFile(...args); }
  dispatchPackageWebhook(...args: Parameters<Owner["dispatchPackageWebhook"]>) { return this.#owner.dispatchPackageWebhook(...args); }
  slateHandlePublicOrAuthed(...args: Parameters<Owner["slateHandlePublicOrAuthed"]>) { return this.#owner.slateHandlePublicOrAuthed(...args); }
  slateHandleManagement(...args: Parameters<Owner["slateHandleManagement"]>) { return this.#owner.slateHandleManagement(...args); }
  slatePlatformMcpCall(...args: Parameters<Owner["slatePlatformMcpCall"]>) { return this.#owner.slatePlatformMcpCall(...args); }
  slateHandleWebhook(...args: Parameters<Owner["slateHandleWebhook"]>) { return this.#owner.slateHandleWebhook(...args); }
  runSlateCronJob(...args: Parameters<Owner["runSlateCronJob"]>) { return this.#owner.runSlateCronJob(...args); }
  slateAuthorizeRealtime(...args: Parameters<Owner["slateAuthorizeRealtime"]>) { return this.#owner.slateAuthorizeRealtime(...args); }
  runSlateIdleArchive(...args: Parameters<Owner["runSlateIdleArchive"]>) { return this.#owner.runSlateIdleArchive(...args); }
  mintEdgeIoTicket(...args: Parameters<NonNullable<Owner["mintEdgeIoTicket"]>>) { return this.#owner.mintEdgeIoTicket!(...args); }
  prepareTurnLease(...args: Parameters<NonNullable<Owner["prepareTurnLease"]>>) { return this.#owner.prepareTurnLease!(...args); }
  warmTurnContext(...args: Parameters<NonNullable<Owner["warmTurnContext"]>>) { return this.#owner.warmTurnContext!(...args); }
  executeEdgeToolBatch(...args: Parameters<NonNullable<Owner["executeEdgeToolBatch"]>>) { return this.#owner.executeEdgeToolBatch!(...args); }
  commitTurnSlice(...args: Parameters<NonNullable<Owner["commitTurnSlice"]>>) { return this.#owner.commitTurnSlice!(...args); }
  commitLivingDelta(...args: Parameters<NonNullable<Owner["commitLivingDelta"]>>) { return this.#owner.commitLivingDelta!(...args); }
  compactColdArchive(...args: Parameters<NonNullable<Owner["compactColdArchive"]>>) { return this.#owner.compactColdArchive!(...args); }
}

export class TockActorDO extends DurableObject<Env> implements Pick<ActorOwner, PublicActorRpc> {
  #actor!: ActorOwner;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const module = await import("./do/TockActorDO.js");
      this.#actor = new module.TockActorDO(ctx, env);
    });
  }

  override alarm() { return this.#actor.alarm(); }
  override fetch(...args: Parameters<ActorOwner["fetch"]>) { return this.#actor.fetch(...args); }
  override webSocketMessage(...args: Parameters<ActorOwner["webSocketMessage"]>) { return this.#actor.webSocketMessage(...args); }
  override webSocketClose(...args: Parameters<ActorOwner["webSocketClose"]>) { return this.#actor.webSocketClose(...args); }
  override webSocketError(...args: Parameters<ActorOwner["webSocketError"]>) { return this.#actor.webSocketError(...args); }
  initActor(...args: Parameters<ActorOwner["initActor"]>) { return this.#actor.initActor(...args); }
  callActor(...args: Parameters<ActorOwner["callActor"]>) { return this.#actor.callActor(...args); }
  getStatus(...args: Parameters<ActorOwner["getStatus"]>) { return this.#actor.getStatus(...args); }
  destroyActor(...args: Parameters<ActorOwner["destroyActor"]>) { return this.#actor.destroyActor(...args); }
  slateApplyMigrations(...args: Parameters<ActorOwner["slateApplyMigrations"]>) { return this.#actor.slateApplyMigrations(...args); }
  slateSqlQuery(...args: Parameters<ActorOwner["slateSqlQuery"]>) { return this.#actor.slateSqlQuery(...args); }
  slateKvOp(...args: Parameters<ActorOwner["slateKvOp"]>) { return this.#actor.slateKvOp(...args); }
  slateDestroyDb(...args: Parameters<ActorOwner["slateDestroyDb"]>) { return this.#actor.slateDestroyDb(...args); }
  slateBroadcast(...args: Parameters<ActorOwner["slateBroadcast"]>) { return this.#actor.slateBroadcast(...args); }
  slatePresence(...args: Parameters<ActorOwner["slatePresence"]>) { return this.#actor.slatePresence(...args); }
  slateRecentEvents(...args: Parameters<ActorOwner["slateRecentEvents"]>) { return this.#actor.slateRecentEvents(...args); }
}

// Adding an owner RPC without forwarding it must fail the build.
type RpcNames = { [K in keyof Owner]-?: NonNullable<Owner[K]> extends (...args: never[]) => unknown ? K : never }[keyof Owner];
type PublicRpc = Exclude<RpcNames, "onStart" | "onRequest">;
type ActorRpcNames = { [K in keyof ActorOwner]-?: ActorOwner[K] extends (...args: never[]) => unknown ? K : never }[keyof ActorOwner];
type PublicActorRpc = Exclude<ActorRpcNames, "onStart" | "onRequest">;
