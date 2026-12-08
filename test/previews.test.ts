// Folder cards on the home screen show a few of the folder's latest pictures.
// The folder list carries the ids of those pictures so the page can fetch
// their thumbnails, without a separate request per folder.

import { describe, it, expect, beforeAll } from "vitest";
import { login, authed } from "./helpers";

let auth: string;

beforeAll(async () => {
  auth = await login();
});

const jpeg = (name: string) => new File([new Uint8Array([0xff, 0xd8, 0xff])], name, { type: "image/jpeg" });

async function upload(folder: string, file: File, withThumb: boolean) {
  const form = new FormData();
  form.set("folder", folder);
  form.set("file", file);
  if (withThumb) form.set("thumbnail", jpeg("thumb.jpg"));
  const res = await authed(auth, "/api/items/file", { method: "POST", body: form });
  expect(res.status).toBe(200);
  return (await res.json<{ id: number }>()).id;
}

type Folder = { name: string; previews: number[] };

async function folderNamed(name: string): Promise<Folder> {
  const { folders } = await (await authed(auth, "/api/folders")).json<{ folders: Folder[] }>();
  return folders.find((f) => f.name === name)!;
}

describe("folder previews", () => {
  it("lists the three newest thumbnails, newest first", async () => {
    const ids = [];
    for (let i = 0; i < 4; i++) ids.push(await upload("Holiday", jpeg(`p${i}.jpg`), true));
    expect((await folderNamed("Holiday")).previews).toEqual([ids[3], ids[2], ids[1]]);
  });

  it("skips non-pictures, files without a thumbnail and items in the trash", async () => {
    const kept = await upload("Mixed", jpeg("kept.jpg"), true);
    const binned = await upload("Mixed", jpeg("binned.jpg"), true);
    await upload("Mixed", jpeg("no-thumb.jpg"), false);
    await upload("Mixed", new File(["%PDF"], "doc.pdf", { type: "application/pdf" }), true);
    await authed(auth, `/api/items/${binned}`, { method: "DELETE" });
    expect((await folderNamed("Mixed")).previews).toEqual([kept]);
  });

  it("is an empty list for a folder with no pictures", async () => {
    await authed(auth, "/api/folders", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Bare" }),
    });
    expect((await folderNamed("Bare")).previews).toEqual([]);
  });
});
