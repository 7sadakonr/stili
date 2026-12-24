import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const web = (name: string) => readFileSync(join(import.meta.dir, "..", "web", name), "utf8");
const ids = [...web("index.html").matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]!);

test("id ในหน้าเว็บไม่ซ้ำ", () => {
  expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
});

test("ทุก $(\"id\") ใน app.js มีใน HTML", () => {
  const used = [...web("app.js").matchAll(/(?<![\w$])\$\("([^"]+)"\)/g)].map((m) => m[1]!);
  expect(used.length).toBeGreaterThan(0);
  expect([...new Set(used)].filter((id) => !ids.includes(id))).toEqual([]);
});
