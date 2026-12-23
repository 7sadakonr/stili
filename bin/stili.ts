#!/usr/bin/env bun
import { openSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "../src/server";
import * as store from "../src/store";

const serverFile = () => join(store.home(), "server.json");
type Info = { pid: number; port: number; token: string };

async function alive(): Promise<Info | null> {
  const info = store.readJson<Info | null>(serverFile(), null);
  if (!info) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${info.port}/api/state`, { headers: { authorization: `Bearer ${info.token}` }, signal: AbortSignal.timeout(2000) });
    return r.ok ? info : null;
  } catch { return null; }
}
const link = (i: Info) => `http://127.0.0.1:${i.port}/?token=${i.token}`;
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

async function main([cmd, ...args]: string[]) {
  if (cmd === "serve") {
    const info = { pid: process.pid, port: Number(flag(args, "--port") ?? process.env.STILI_PORT ?? 4777), token: crypto.randomUUID().replaceAll("-", "") };
    const s = createServer(info);
    store.writeJson(serverFile(), { ...info, port: s.port });
    console.log(link({ ...info, port: s.port }));
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { s.stop(); process.exit(0); });
  } else if (cmd === "open") {
    try { console.log(`เพิ่มโปรเจกต์: ${store.addProject(process.cwd()).name}`); }
    catch { console.log("โฟลเดอร์นี้ไม่ใช่ git repo เพิ่มโปรเจกต์จากหน้าเว็บได้"); }
    let info = await alive();
    if (!info) {
      mkdirSync(store.home(), { recursive: true });
      const log = openSync(join(store.home(), "server.log"), "a");
      Bun.spawn([process.execPath, import.meta.path, "serve", ...args.filter((a) => a !== "--no-browser")], { stdio: ["ignore", log, log], detached: true }).unref();
      for (let i = 0; i < 50 && !info; i++) { await Bun.sleep(100); info = await alive(); }
      if (!info) throw new Error(`เปิด server ไม่สำเร็จ ดู ${join(store.home(), "server.log")}`);
    }
    console.log(link(info));
    if (!args.includes("--no-browser")) Bun.spawn([process.platform === "darwin" ? "open" : "xdg-open", link(info)]);
  } else if (cmd === "bug") {
    // stdin: บรรทัดแรกเป็นหัวข้อ ที่เหลือเป็นรายละเอียด
    const [first = "", ...rest] = args.length ? [] : (await Bun.stdin.text()).trim().split("\n");
    const input = args.length ? { title: args[0]!, body: flag(args, "--body") ?? "" } : { title: first, body: rest.join("\n").trim() };
    const t = store.addTask(store.addProject(process.cwd()), { ...input, source: "cli" });
    console.log(`เข้าคิวแล้ว ${t.id}: ${t.title}`);
    if (!(await alive())) console.log("server ยังไม่เปิด ใช้ /stili:web เพื่อให้เริ่มทำงาน");
  } else if (cmd === "status") {
    console.log((await alive()) ? "server: เปิดอยู่" : "server: ปิดอยู่");
    for (const p of store.projects()) {
      console.log(`\n${p.name} (${p.path})`);
      for (const t of store.tasks(p).slice(-15))
        console.log(`  ${t.status.padEnd(9)} ${t.title}${t.prUrl ? ` ${t.prUrl}` : t.reason ? ` — ${t.reason}` : ""}`);
    }
  } else if (cmd === "stop") {
    const info = await alive();
    if (!info) return console.log("server ไม่ได้เปิดอยู่");
    process.kill(info.pid, "SIGTERM");
    unlinkSync(serverFile());
    console.log("ปิด server แล้ว");
  } else {
    console.log("ใช้: stili open|serve|bug|status|stop");
  }
}

await main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
