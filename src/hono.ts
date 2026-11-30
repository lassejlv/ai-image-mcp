//! The Hono environment shared by every route.

import type { Effect } from "effect";

import type { Env } from "./env.ts";
import type { AuthMode } from "./oauth/index.ts";
import type { Services } from "./runtime.ts";

/** Runs an effect with this request's services. */
export type Run = <A>(effect: Effect.Effect<A, never, Services>) => Promise<A>;

export interface HonoEnv {
  readonly Bindings: Env;
  readonly Variables: {
    readonly run: Run;
    readonly auth: AuthMode;
    readonly publicUrl: string;
  };
}
