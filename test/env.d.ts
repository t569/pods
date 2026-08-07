import type { Env as PodEnv } from "../src/pod";

// Gives `env` in tests the same bindings the Worker gets.
declare global {
  namespace Cloudflare {
    interface Env extends PodEnv {}
  }
}
