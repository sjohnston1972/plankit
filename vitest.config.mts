// vitest.config.ts — test runner setup.
//
// Tests run inside workerd, the same runtime Cloudflare uses in production,
// via @cloudflare/vitest-pool-workers. That means the D1 and R2 bindings the
// tests use are real (locally simulated) ones, not hand-written fakes — so a
// test that passes here is genuine evidence the Worker works.
//
// Bindings are declared here rather than read from wrangler.jsonc on purpose:
// the production config carries a custom-domain route and an "unsafe"
// rate-limit binding that don't exist in the test runtime, and tests must
// never touch real Cloudflare resources or need a Cloudflare account.

import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      // Load src/index.ts as the Worker under test, so integration tests can
      // call SELF.fetch(...) and hit the real routes.
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-06-01",
        compatibilityFlags: ["nodejs_compat"],
        d1Databases: ["DB"],
        r2Buckets: ["BUCKET"],
        bindings: {
          // Deliberately tiny so the "file too large" paths are cheap to test.
          MAX_UPLOAD_BYTES: "1024",
          // PBKDF2 hash of TEST_PASSWORD (see test/helpers.ts). Precomputed so
          // tests are deterministic; it protects nothing real.
          AUTH_PASSWORD_HASH:
            "pbkdf2$100000$cGxhbmtpdHRlc3RzYWx0MQ==$fWLPSR5ripAk59c4FeJXj5ZyxuOdfBw2GUHeSld3Ajc=",
          SESSION_SECRET: "test-session-secret",
        },
        // In production ASSETS serves the SPA out of /public. Tests only
        // exercise the API, so a stub keeps the catch-all route from
        // exploding if something falls through to it.
        serviceBindings: {
          ASSETS: () => new Response("<!doctype html><title>plankit</title>"),
        },
      },
    }),
  ],
  test: {
    setupFiles: ["./test/setup.ts"],
  },
});
