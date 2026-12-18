/**
 * An edge turn this tab streams whose prompt's entry has not landed yet: `live.run.taskId` is `edge:<operationId>`. Its
 * live items open their own run rather than fold into the one before. Kept apart from `turnItems` so the store can
 * name it without loading the transcript.
 */
export const EDGE_TURN_PREFIX = "edge:";

export const edgeTurnPromptId = (taskId: string | undefined): string | null =>
  taskId?.startsWith(EDGE_TURN_PREFIX) ? taskId.slice(EDGE_TURN_PREFIX.length) : null;
