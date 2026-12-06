// The one Node API this Worker uses (via the nodejs_compat flag). Declared by
// hand so we don't pull every Node.js type into a Workers project.
declare module "node:zlib" {
  export function crc32(data: Uint8Array | string, value?: number): number;
}
