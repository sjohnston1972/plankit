// Tests for the December 2026 audit fixes (GitHub issues #7–#30). Each block
// names the issue it guards, so a failure points straight at what regressed.

import { env } from "cloudflare:test";
import { describe, it, expect, beforeAll } from "vitest";
import { login, authed, anon } from "./helpers";

let auth: string;

beforeAll(async () => {
  auth = await login();
});

const json = { "Content-Type": "application/json" };

async function upload(folder: string, file: File, thumb?: File) {
  const form = new FormData();
  form.set("folder", folder);
  form.set("file", file);
  if (thumb) form.set("thumbnail", thumb);
  const res = await authed(auth, "/api/items/file", { method: "POST", body: form });
  expect(res.status).toBe(200);
  return res.json<{ id: number; folder: { id: number }; item: { id: number; thumb_key: string | null } }>();
}

async function note(folder: string, text: string) {
  const res = await authed(auth, "/api/items/text", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ folder, text }),
  });
  expect(res.status).toBe(200);
  return res.json<{ id: number; folder: { id: number; name: string }; item: Record<string, unknown> }>();
}

async function keysOf(id: number) {
  return (await env.DB.prepare("SELECT file_key, thumb_key FROM items WHERE id = ?")
    .bind(id)
    .first<{ file_key: string; thumb_key: string | null }>())!;
}

// ── #7 Range requests ───────────────────────────────────────────────────────

describe("byte ranges and Content-Length (#7)", () => {
  const body = "0123456789abcdefghij"; // 20 bytes
  let id: number;
  beforeAll(async () => {
    id = (await upload("Ranges", new File([body], "clip.mp4", { type: "video/mp4" }))).id;
  });

  it("sends Content-Length and advertises range support on a normal request", async () => {
    const res = await authed(auth, `/api/files/${id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-length")).toBe("20");
    expect(res.headers.get("accept-ranges")).toBe("bytes");
    expect(await res.text()).toBe(body);
  });

  it("answers a byte range with 206 and just those bytes", async () => {
    const res = await authed(auth, `/api/files/${id}`, { headers: { Range: "bytes=2-5" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 2-5/20");
    expect(res.headers.get("content-length")).toBe("4");
    expect(await res.text()).toBe("2345");
  });

  it("handles open-ended and suffix ranges", async () => {
    const open = await authed(auth, `/api/files/${id}`, { headers: { Range: "bytes=15-" } });
    expect(open.status).toBe(206);
    expect(open.headers.get("content-range")).toBe("bytes 15-19/20");
    expect(await open.text()).toBe("fghij");

    const suffix = await authed(auth, `/api/files/${id}`, { headers: { Range: "bytes=-3" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe("bytes 17-19/20");
    expect(await suffix.text()).toBe("hij");
  });

  it("answers 416 for a range that starts past the end", async () => {
    const res = await authed(auth, `/api/files/${id}`, { headers: { Range: "bytes=100-200" } });
    expect(res.status).toBe(416);
    expect(res.headers.get("content-range")).toBe("bytes */20");
  });

  it("supports ranges on public share links too", async () => {
    const share = await authed(auth, `/api/items/${id}/share`, { method: "POST", headers: json, body: "{}" });
    const { token } = await share.json<{ token: string }>();
    const res = await anon(`/s/${token}`, { headers: { Range: "bytes=0-1" } });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe("01");
  });
});

// ── #8 batched deletes ──────────────────────────────────────────────────────

describe("deleting removes the stored files (#8)", () => {
  const jpeg = () => new File([new Uint8Array([0xff, 0xd8, 0xff])], "t.jpg", { type: "image/jpeg" });

  it("deleting a folder removes its rows and every blob and thumbnail", async () => {
    const a = await upload("Doomed", new File(["a"], "a.png", { type: "image/png" }), jpeg());
    const b = await upload("Doomed", new File(["b"], "b.txt", { type: "text/plain" }));
    const keys = [await keysOf(a.id), await keysOf(b.id)];
    expect(keys[0].thumb_key).toBeTruthy();

    const res = await authed(auth, `/api/folders/${a.folder.id}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    for (const k of keys) {
      expect(await env.BUCKET.head(k.file_key)).toBe(null);
      if (k.thumb_key) expect(await env.BUCKET.head(k.thumb_key)).toBe(null);
    }
    expect(await env.DB.prepare("SELECT id FROM folders WHERE id = ?").bind(a.folder.id).first()).toBe(null);
  });

  it("emptying the trash removes the trashed items' blobs and nothing else", async () => {
    const gone = await upload("TrashTest", new File(["x"], "x.txt", { type: "text/plain" }));
    const kept = await upload("TrashTest", new File(["y"], "y.txt", { type: "text/plain" }));
    const goneKeys = await keysOf(gone.id);
    const keptKeys = await keysOf(kept.id);
    await authed(auth, `/api/items/${gone.id}`, { method: "DELETE" });

    const res = await authed(auth, "/api/trash", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await env.BUCKET.head(goneKeys.file_key)).toBe(null);
    expect(await env.BUCKET.head(keptKeys.file_key)).not.toBe(null);
  });

  it("purging one item removes its blob", async () => {
    const one = await upload("TrashTest", new File(["z"], "z.txt", { type: "text/plain" }));
    const k = await keysOf(one.id);
    await authed(auth, `/api/items/${one.id}?purge=1`, { method: "DELETE" });
    expect(await env.BUCKET.head(k.file_key)).toBe(null);
  });
});

// ── #15 thumbnail content type ──────────────────────────────────────────────

describe("thumbnails are always JPEG (#15)", () => {
  it("ignores a client-supplied thumbnail type", async () => {
    const evil = new File(["<script>alert(1)</script>"], "t.html", { type: "text/html" });
    const up = await upload("Thumbs", new File(["img"], "p.png", { type: "image/png" }), evil);
    const res = await authed(auth, `/api/thumbs/${up.id}`);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    const stored = await env.BUCKET.head((await keysOf(up.id)).thumb_key!);
    expect(stored!.httpMetadata!.contentType).toBe("image/jpeg");
  });
});

// ── #16 share expiry cap ────────────────────────────────────────────────────

describe("share link expiry (#16)", () => {
  it("caps an absurd expiry at a year instead of never expiring", async () => {
    const { id } = await note("Shares", "hello");
    const res = await authed(auth, `/api/items/${id}/share`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ hours: 1e20 }),
    });
    const { expires_at } = await res.json<{ expires_at: string | null }>();
    expect(expires_at).not.toBe(null);
    const days = (new Date(expires_at!.replace(" ", "T") + "Z").getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(364);
    expect(days).toBeLessThan(366);
  });

  it("still treats 0 as never", async () => {
    const { id } = await note("Shares", "forever");
    const res = await authed(auth, `/api/items/${id}/share`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ hours: 0 }),
    });
    expect((await res.json<{ expires_at: string | null }>()).expires_at).toBe(null);
  });
});

// ── #28 case-insensitive folder names ───────────────────────────────────────

describe("folder names ignore case (#28)", () => {
  it("drops into the existing folder whatever the case", async () => {
    const a = await note("Recipes", "soup");
    const b = await note("recipes", "stew");
    const c = await note("  RECIPES ", "pie");
    expect(b.folder.id).toBe(a.folder.id);
    expect(c.folder.id).toBe(a.folder.id);
    expect(c.folder.name).toBe("Recipes");
  });

  it("refuses a rename that only differs in case from another folder", async () => {
    await note("Alpha", "x");
    const beta = await note("Beta", "y");
    const res = await authed(auth, `/api/folders/${beta.folder.id}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ name: "ALPHA" }),
    });
    expect(res.status).toBe(409);
  });

  it("allows re-casing a folder's own name", async () => {
    const g = await note("gamma", "z");
    const res = await authed(auth, `/api/folders/${g.folder.id}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ name: "Gamma" }),
    });
    expect(res.status).toBe(200);
  });
});

// ── #30 bulk actions over 100 items ─────────────────────────────────────────

describe("bulk move and trash with many items (#30)", () => {
  it("handles 150 ids in one request (D1 allows only 100 bound parameters)", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 150; i++) {
      const r = await env.DB.prepare(
        "INSERT INTO items (folder_id, type, text_content) VALUES ((SELECT id FROM folders WHERE name = 'Recipes'), 'text', ?)"
      )
        .bind(`bulk ${i}`)
        .run();
      ids.push(r.meta.last_row_id);
    }
    const move = await authed(auth, "/api/items/move", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ ids, folder: "Bulk" }),
    });
    expect(move.status).toBe(200);
    const moved = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM items i JOIN folders f ON f.id = i.folder_id WHERE f.name = 'Bulk'"
    ).first<{ n: number }>();
    expect(moved!.n).toBe(150);

    const del = await authed(auth, "/api/items/bulk-delete", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ ids }),
    });
    expect(del.status).toBe(200);
    const trashed = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM items i JOIN folders f ON f.id = i.folder_id WHERE f.name = 'Bulk' AND deleted_at IS NOT NULL"
    ).first<{ n: number }>();
    expect(trashed!.n).toBe(150);
  });
});

// ── #21 thumbnail backfill, #22 items returned for in-place updates ─────────

describe("adding a thumbnail later (#21)", () => {
  it("stores a thumbnail for an image that had none", async () => {
    const up = await upload("Phone", new File(["big image"], "photo.jpg", { type: "image/jpeg" }));
    expect(up.item.thumb_key).toBe(null);

    const form = new FormData();
    form.set("thumbnail", new File([new Uint8Array([0xff, 0xd8])], "thumb.jpg", { type: "image/jpeg" }));
    const res = await authed(auth, `/api/items/${up.id}/thumb`, { method: "POST", body: form });
    expect(res.status).toBe(200);
    expect((await authed(auth, `/api/thumbs/${up.id}`)).status).toBe(200);
  });

  it("refuses thumbnails for non-images", async () => {
    const up = await upload("Phone", new File(["text"], "a.txt", { type: "text/plain" }));
    const form = new FormData();
    form.set("thumbnail", new File([new Uint8Array([1])], "thumb.jpg", { type: "image/jpeg" }));
    expect((await authed(auth, `/api/items/${up.id}/thumb`, { method: "POST", body: form })).status).toBe(400);
  });
});

describe("create and edit return the item (#22)", () => {
  it("returns the new note, ready to draw", async () => {
    const r = await note("Inplace", "hello there");
    expect(r.item).toMatchObject({ id: r.id, type: "text", text_content: "hello there", folder_id: r.folder.id });
  });

  it("returns the edited note", async () => {
    const { id } = await note("Inplace", "draft");
    const res = await authed(auth, `/api/items/${id}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ title: "Named", text: "final" }),
    });
    expect((await res.json<{ item: Record<string, unknown> }>()).item).toMatchObject({
      id,
      title: "Named",
      text_content: "final",
    });
  });
});
