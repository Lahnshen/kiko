import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A promise the Worker awaited rejected, for the routes that answer some rejections themselves. */
class CallRejected extends Schema.TaggedError<CallRejected, { readonly brand: unique symbol }>()("CallRejected", {
  cause: Schema.Defect(),
}) {}

/** A call across the Worker's promise boundary whose rejection the caller inspects; any other call is `Effect.promise`. */
export const attempt = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: (cause) => new CallRejected({ cause }) });
