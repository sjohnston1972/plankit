// Types for the test environment.
//
// `cloudflare:test` is a virtual module the Workers test pool provides at
// runtime. It types its `env` export as Cloudflare.Env, so declaring the
// bindings there is what makes `env.DB` and `env.BUCKET` properly typed in
// the tests. They must match the bindings declared in vitest.config.mts.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

declare namespace Cloudflare {
  interface Env {
    DB: D1Database;
    BUCKET: R2Bucket;
    ASSETS: Fetcher;
    ACCESS_TEAM_DOMAIN: string;
    ACCESS_AUD: string;
    ACCESS_EMAIL: string;
    DEV_ACCESS_BYPASS: string;
    MAX_UPLOAD_BYTES: string;
  }
}

// schema.sql is imported as a string via Vite's ?raw suffix (see test/setup.ts).
declare module "*.sql?raw" {
  const content: string;
  export default content;
}
