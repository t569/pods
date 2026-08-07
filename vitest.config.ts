import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

// Alarms, hibernation and R2 only behave like themselves inside workerd, so the whole
// suite runs there rather than keeping two pools for the sake of a few pure functions.
// The bindings come from wrangler.jsonc, so the tests see the real shape of the app.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Not a real secret: in production this comes from `wrangler secret put`.
      miniflare: { bindings: { ADMIN_TOKEN: "open-sesame" } },
    }),
  ],
});
