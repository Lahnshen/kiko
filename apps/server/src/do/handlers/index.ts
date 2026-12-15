import { RpcProtocol, StreamTags } from "@kiko/protocol";
import { artifactHandlers } from "./artifacts.js";
import { pipelineHandlers, pushHandlers, routineHandlers } from "./automation.js";
import { chatHandlers } from "./chat.js";
import { fileHandlers, workspaceHandlers } from "./files.js";
import { catalogHandlers, pluginHandlers } from "./catalog.js";
import { mcpHandlers } from "./mcp.js";
import { providerHandlers } from "./providers.js";
import { memoryHandlers, notesHandlers, vaultHandlers } from "./memory.js";
import { modelHandlers } from "./models.js";
import { packageHandlers } from "./packages.js";
import { scriptHandlers } from "./scripts.js";
import { sessionHandlers } from "./session.js";
import { settingsHandlers } from "./settings.js";
import { skillHandlers } from "./skills.js";
import { subagentHandlers } from "./subagents.js";
import { surfaceHandlers } from "./surfaces.js";
import { taskHandlers } from "./tasks.js";
import { threadHandlers } from "./threads.js";

/** The methods the RPC server answers: subscriptions are served by the socket broadcast in StreamHub instead. */
export const UnaryProtocol = RpcProtocol.omit(...StreamTags);

/** Every unary method's handler; the compiler rejects a missing or mistyped one. */
export const HandlersLayer = UnaryProtocol.toLayer({
  ...artifactHandlers,
  ...chatHandlers,
  ...sessionHandlers,
  ...taskHandlers,
  ...surfaceHandlers,
  ...settingsHandlers,
  ...modelHandlers,
  ...mcpHandlers,
  ...catalogHandlers,
  ...pluginHandlers,
  ...skillHandlers,
  ...subagentHandlers,
  ...providerHandlers,
  ...memoryHandlers,
  ...notesHandlers,
  ...vaultHandlers,
  ...threadHandlers,
  ...pushHandlers,
  ...pipelineHandlers,
  ...routineHandlers,
  ...scriptHandlers,
  ...workspaceHandlers,
  ...fileHandlers,
  ...packageHandlers,
});
