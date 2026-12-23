import { expect, test } from "bun:test";
import { createServer } from "../src/server";
import * as store from "../src/store";
import { sandbox } from "./fixtures";

test("API needs the token, same origin and JSON", async () => {
  const { repo } = sandbox();
  store.saveConfig({ loop: false });
  const s = createServer({ port: 0, token: "secret", poll: false });
  const base = `http://127.0.0.1:${s.port}`;
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(base + path, { method: "POST", headers: { cookie: `stili_${s.port}=secret`, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  try {
    expect((await fetch(`${base}/api/state`)).status).toBe(401);
    expect((await fetch(`${base}/api/state`, { headers: { authorization: "Bearer secret", host: "evil.example" } })).status).toBe(403);
    const login = await fetch(`${base}/?token=secret`, { redirect: "manual" });
    expect(login.headers.get("set-cookie")).toContain("HttpOnly");
    expect((await post("/api/loop", { on: true }, { origin: "http://evil.example" })).status).toBe(403);
    expect((await post("/api/loop", { on: false }, { "content-type": "text/plain" })).status).toBe(403);
    const p = await (await post("/api/projects", { path: repo })).json() as { id: string };
    expect((await post("/api/tasks", { projectId: p.id, title: "  " })).status).toBe(400);
    expect((await post("/api/tasks", { projectId: p.id, title: "bug" })).status).toBe(200);
    const state = await (await fetch(`${base}/api/state`, { headers: { authorization: "Bearer secret" } })).json() as any;
    expect(state.tasks.map((t: any) => t.title)).toEqual(["bug"]);
    expect((await fetch(`${base}/..%2fpackage.json`, { headers: { authorization: "Bearer secret" } })).status).toBe(404);
  } finally {
    s.stop();
  }
});
