const $ = (id) => document.getElementById(id);
const PHASE = { backlog: "เก็บไว้", queued: "รอคิว", running: "กำลังทำ", done: "รอรีวิว", pr: "อยู่ใน PR รอคุณรีวิว", escalated: "ติดอยู่ รอคุณ", stopped: "หยุดแล้ว", closed: "เสร็จ" };
const STEP_MARK = { todo: "○", doing: "◐", done: "✓", failed: "✗" };
const COLUMNS = [
  { id: "todo", name: "รอทำ" },
  { id: "doing", name: "กำลังทำ" },
  { id: "review", name: "รอรีวิว" },
];

let S = { settings: {}, projects: [], tasks: [], terminals: { sessions: [] } };
/** โปรเจกต์ที่เลือก "" คือทั้งหมด */
let project = localStorage.getItem("stili.project") ?? "";
let selected = null;
let showDone = false;
/** agent ที่เปิดดูรายละเอียดอยู่ และตัวที่ช่องสั่งต่อกำลังจะส่งถึง */
let shownAgent = null;
let talking = null;

// สร้าง element ด้วย textContent เท่านั้น ข้อความจาก agent ไม่ถูกตีความเป็น HTML
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false && k !== ""));
  return el;
}
const options = (list, value) => (select) => {
  select.replaceChildren(...list.map(([v, label]) => h("option", { value: v }, label)));
  if (list.some(([v]) => v === value)) select.value = value;
};

function fail(message) { $("error").textContent = message; $("error").hidden = !message; }
const OFFLINE = "ต่อ server ของ stili ไม่ได้ เปิดใหม่ด้วย stili open แล้วลองอีกครั้ง";
async function send(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  if (!r) { fail(OFFLINE); return { ok: false, data: {}, error: OFFLINE }; }
  const data = await r.json().catch(() => ({}));
  const error = r.ok ? "" : data.error || `คำสั่งไม่สำเร็จ (${r.status})`;
  await refresh();
  return { ok: r.ok, data, error };
}
async function post(path, body) {
  const r = await send(path, body);
  fail(r.error);
  return r.ok;
}

/** ลิงก์ที่มาจาก server รับเฉพาะ https */
const link = (url, label) => (url?.startsWith("https://") ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label) : null);
const projectName = (id) => S.projects.find((p) => p.id === id)?.name ?? "";
const prOf = (t) => t.prUrl ?? t.batchPr;
const columnOf = (t) => (t.status === "backlog" || t.status === "queued" ? "todo" : t.status === "running" ? "doing" : "review");
const stuck = (t) => t.status === "escalated" || t.status === "stopped";
const noClaude = (t) => !S.terminals.sessions.some((s) => s.projectId === t.projectId);

/** บรรทัดเดียวบอกว่าการ์ดนี้เป็นอย่างไร */
function note(t) {
  if (stuck(t)) return t.reason?.split("\n")[0] ?? PHASE[t.status];
  if (t.status === "running") return "ทำใน terminal";
  if (t.status === "queued" && t.waitUntil) return `รอโควตาถึง ${new Date(t.waitUntil).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })}`;
  if (t.status === "queued" && noClaude(t)) return "รอเปิด claude ในโปรเจกต์นี้";
  if (t.status === "done") return t.reason ?? (t.handoff && !t.manual ? "กำลังรวมเข้า PR" : t.ws?.branch ?? "ตรวจแล้วกดปิด");
  if (t.status === "pr") return prOf(t) ? "" : "กำลังเปิด PR";
  return "";
}

// การ์ดถูกวาดใหม่บ่อย ตั้งจังหวะตามนาฬิกาเพื่อไม่ให้แสงเริ่มใหม่ทุกครั้ง
const BEAT = 2000;
const glow = (el) => { el.style.setProperty("--beat", `-${Date.now() % BEAT}ms`); return el; };

function card(t) {
  const line = note(t);
  const el = h("button", { type: "button", className: `card${t.id === selected ? " sel" : ""}${columnOf(t) === "doing" ? " run" : ""}${stuck(t) ? " stuck" : ""}`, onclick: () => open(t.id) },
    h("span", { className: "m" }, `${t.key}${project ? "" : ` · ${projectName(t.projectId)}`}`),
    h("span", { className: "title" }, `${stuck(t) ? "⚠ " : ""}${t.title}`),
    line ? h("span", { className: `m${stuck(t) ? " warn" : ""}` }, columnOf(t) === "doing" ? `⏳ ${line}` : line) : null,
    prOf(t) && t.status !== "closed" ? h("span", { className: "m pr" }, "มี PR ↗") : null);
  return columnOf(t) === "doing" ? glow(el) : el;
}

const shown = () => S.tasks.filter((t) => !project || t.projectId === project);
const order = (a, b) => Number(stuck(b)) - Number(stuck(a)) || (a.order ?? a.createdAt) - (b.order ?? b.createdAt);

function renderBoard() {
  const list = shown();
  $("board").replaceChildren(...COLUMNS.map((c) => {
    const cards = list.filter((t) => t.status !== "closed" && columnOf(t) === c.id).sort(order);
    const done = c.id === "review" ? list.filter((t) => t.status === "closed").sort((a, b) => b.createdAt - a.createdAt) : [];
    return h("section", { className: "column", ariaLabel: c.name },
      h("h2", {}, c.name, h("span", { className: "m" }, String(cards.length))),
      h("div", { className: "cards" },
        ...cards.map(card),
        done.length ? h("button", { type: "button", className: "fold", ariaExpanded: String(showDone), onclick: () => { showDone = !showDone; render(); } }, `${showDone ? "▾" : "▸"} เสร็จแล้ว (${done.length})`) : null,
        ...(showDone ? done.slice(0, 30).map(card) : [])));
  }));
}

function renderTop() {
  const tab = (id, label) => h("button", { type: "button", className: "tab", ariaPressed: String(project === id), onclick: () => { project = id; localStorage.setItem("stili.project", id); render(); } }, label);
  $("projects").replaceChildren(tab("", "ทั้งหมด"), ...S.projects.filter((p) => p.id === project || S.tasks.some((t) => t.projectId === p.id)).map((p) => tab(p.id, p.name)));
  const rounds = S.projects.filter((p) => (!project || p.id === project) && p.batch).flatMap((p) => {
    const n = S.tasks.filter((t) => t.projectId === p.id && t.batched && t.status === "pr").length;
    const open = link(p.batch.prUrl, `PR ของ ${p.name} รอรีวิว (${n} งาน) ↗`);
    const bad = p.batch.error ? h("span", { className: "bad" }, `${p.name}: เปิด PR ไม่ได้ จะลองใหม่เอง · ${p.batch.error.split("\n")[0]}`) : null;
    return [open, bad].filter(Boolean);
  });
  if (S.lowDisk !== undefined) rounds.unshift(h("span", { className: "bad" }, `พื้นที่เหลือ ${S.lowDisk} GB จึงยังไม่เริ่มการ์ดใหม่`));
  $("batch").hidden = !rounds.length;
  $("batch").replaceChildren(...rounds);
}

/* ---------- แผงการ์ด ---------- */

const current = () => S.tasks.find((t) => t.id === selected);

const minutes = (ms) => (ms < 60_000 ? "ไม่ถึงนาที" : `${Math.floor(ms / 60_000)} นาที`);
/** ผู้ตรวจตอบเป็น json ท้ายรายงาน */
function verdict(a) {
  if (a.type !== "stili:reviewer" || a.status !== "done") return "";
  const pass = [...(a.report ?? "").matchAll(/"pass"\s*:\s*(true|false)/g)].at(-1)?.[1];
  return pass === "true" ? "ผ่าน" : pass === "false" ? "ไม่ผ่าน" : "";
}

/** ต้นไม้ของ Orchestrator และ agent ในแชตที่ถือการ์ด */
function agentTree(t) {
  const session = t.status === "running" && S.terminals.sessions.find((s) => s.sessionId === t.session);
  if (!session) return null;
  const agents = session.agents ?? [];
  const stall = (S.settings.stallMinutes ?? 0) * 60_000;
  const waiting = agents.filter((a) => !a.parent && a.status === "doing").length;
  const rows = [h("div", { className: "agent" },
    h("span", { className: "dot doing" }, "◐"),
    h("span", { className: "who" }, "Orchestrator"),
    h("span", { className: "what" }, waiting ? `รอ agent ${waiting} ตัว` : session.activity ?? (session.working ? "กำลังคิด" : "ว่าง")))];
  const add = (a, depth) => {
    const family = agents.filter((c) => c.parent === a.id);
    const silent = Date.now() - Math.max(a.seenAt, ...family.map((c) => c.seenAt));
    const quiet = a.status === "doing" && stall && silent > stall;
    const result = verdict(a);
    const state = quiet ? "quiet" : result === "ไม่ผ่าน" ? "failed" : a.status;
    const what = a.status === "doing"
      ? quiet ? `เงียบ ${minutes(silent)}` : `${a.activity ?? "กำลังคิด"} · ${minutes(Date.now() - a.startedAt)}`
      : `${a.status === "stopped" ? "ถูกหยุด" : result || "เสร็จ"} · ${minutes(a.seenAt - a.startedAt)}`;
    const expanded = shownAgent === a.id;
    const button = (label, onclick) => h("button", { type: "button", className: "small", onclick }, label);
    rows.push(h("div", { className: `agent${depth ? " child" : ""}` },
      h("span", { className: `dot ${state}` }, { doing: "◐", done: "✓", stopped: "■", quiet: "⚠", failed: "✗" }[state]),
      h("button", { type: "button", className: "who", ariaExpanded: String(expanded), onclick: () => { shownAgent = expanded ? null : a.id; render(); } }, a.title),
      h("span", { className: `what${quiet ? " warn" : ""}` }, what),
      a.status === "doing" ? button("สั่ง", () => talk({ taskId: t.id, agentId: a.id, title: a.title })) : null,
      a.status === "doing" ? button("หยุด", () => post("/api/agent/stop", { taskId: t.id, agentId: a.id })) : null,
      a.status !== "doing" && a.report ? button("ดูรายงาน", () => { shownAgent = expanded ? null : a.id; render(); }) : null));
    if (expanded) rows.push(h("div", { className: "agentDetail" },
      a.history?.length ? h("pre", {}, a.history.join("\n")) : h("p", { className: "m" }, "ยังไม่มีการใช้เครื่องมือ"),
      a.report ? h("p", { className: "text" }, a.report) : null,
      a.status === "doing" ? null : button("สั่งต่อ", () => talk({ taskId: t.id, agentId: a.id, title: a.title }))));
    family.forEach((c) => add(c, depth + 1));
  };
  agents.filter((a) => !a.parent || !agents.some((p) => p.id === a.parent)).forEach((a) => add(a, 0));
  return h("div", {}, h("h3", {}, "Agent"), ...rows);
}

function talk(target) {
  talking = target;
  renderPanel();
  $("msg").focus();
}

function stepRow(t, s) {
  return h("div", { className: "stepRow" },
    h("p", { className: `step ${s.status}` }, `${STEP_MARK[s.status]} ${s.title}${s.note ? ` · ${s.note}` : ""}${s.attempts ? ` (ไม่ผ่าน ${s.attempts} ครั้ง)` : ""}`),
    t.status === "running" && t.orchestrated
      ? h("button", { type: "button", className: "small", onclick: () => post("/api/step/redo", { taskId: t.id, stepId: s.id }) }, "ทำใหม่")
      : null);
}

function renderPanel() {
  const t = current();
  $("panel").hidden = !t;
  if (!t) return;
  const busy = t.status === "running" || t.status === "queued";
  const act = (label, run, cls = "") => h("button", { type: "button", className: cls, onclick: run }, label);
  const move = (to) => post("/api/tasks/move", { taskId: t.id, to });
  $("head").replaceChildren(
    h("span", { className: "m" }, `${t.key} · ${projectName(t.projectId)} · ${PHASE[t.status]}`),
    h("h2", {}, t.title));
  $("actions").replaceChildren(...[
    link(prOf(t), "เปิด PR ใน GitHub ↗"),
    t.status === "backlog" ? act("ให้ทำเลย", () => move("queued"), "pri") : null,
    busy ? act("หยุดทั้งการ์ด", () => post("/api/stop", { taskId: t.id })) : null,
    t.status !== "running" && t.status !== "closed" ? act("ปิด", () => move("closed")) : null,
  ].filter(Boolean));
  const steps = t.steps ?? [];
  const block = (title, text) => (text && text !== "-" ? h("div", {}, h("h3", {}, title), h("p", { className: "text" }, text)) : null);
  $("detail").replaceChildren(...[
    note(t) ? h("p", { className: stuck(t) ? "warn" : "m" }, note(t)) : null,
    block("ผล", t.summary?.result),
    block("ที่ไม่สำเร็จ", t.summary?.failed),
    t.decided?.length ? block("ติดแล้วลองใหม่เอง", t.decided.join("\n")) : null,
    t.loops?.length ? block("รอบที่ทำจนถึงเป้า", t.loops.map((l, i) => `รอบ ${i + 1}: ${l.pass ? "ผ่าน" : `ยังขาด ${l.reason}`}`).join("\n")) : null,
    agentTree(t),
    steps.length ? h("div", {}, h("h3", {}, "งานย่อย"), ...steps.map((s) => stepRow(t, s))) : null,
    t.ws?.branch ? h("p", { className: "m" }, `branch ${t.ws.branch}`) : null,
    block("คำสั่งงาน", t.body),
  ].filter(Boolean));
  $("say").hidden = ["queued", "backlog", "closed"].includes(t.status);
  if (talking && (talking.taskId !== t.id || t.status !== "running")) talking = null;
  $("msg").placeholder = talking ? `สั่ง ${talking.title} แล้วกด Enter (Esc ยกเลิก)` : "สั่งต่อ แล้วกด Enter";
}

function open(id) {
  selected = id === selected ? null : id;
  shownAgent = null;
  talking = null;
  $("msg").value = "";
  render();
}

/* ---------- สั่งงาน ---------- */

function renderComposer() {
  $("composer").hidden = !S.projects.length;
  const select = $("cproject");
  select.hidden = !!project;
  const key = JSON.stringify(S.projects.map((p) => [p.id, p.name]));
  if (select.dataset.key !== key) {
    select.dataset.key = key;
    options(S.projects.map((p) => [p.id, p.name]), select.value)(select);
  }
}

$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const [title, ...rest] = $("ctext").value.trim().split("\n");
  if (!title) return;
  const long = title.length > 120;
  if (await post("/api/tasks", { projectId: project || $("cproject").value, title: long ? `${title.slice(0, 80)}…` : title, body: long ? $("ctext").value.trim() : rest.join("\n").trim() }))
    $("ctext").value = "";
};
$("ctext").onkeydown = (e) => {
  // isComposing: กด Enter เพื่อเลือกคำของแป้นพิมพ์ ยังไม่ใช่การส่ง
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
};
$("say").onsubmit = async (e) => {
  e.preventDefault();
  const sent = talking
    ? await post("/api/agent/say", { taskId: talking.taskId, agentId: talking.agentId, text: $("msg").value })
    : await post("/api/say", { taskId: selected, text: $("msg").value });
  if (sent) { $("msg").value = ""; talking = null; renderPanel(); }
};
$("closePanel").onclick = () => open(selected);
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !selected) return;
  if (talking) { talking = null; renderPanel(); }
  else open(selected);
});
// เวลาที่ผ่านไปและความเงียบเปลี่ยนเองโดยไม่มีเหตุการณ์จาก server
setInterval(() => { if (selected) renderPanel(); }, 30_000);

function render() {
  renderTop();
  renderBoard();
  renderPanel();
  renderComposer();
}

async function refresh() {
  const r = await fetch("/api/state").catch(() => null);
  if (!r) return fail(OFFLINE);
  if (!r.ok) return fail("สิทธิ์เข้าใช้หมดอายุ เปิดใหม่ด้วย /stili:web");
  S = await r.json();
  if (project && !S.projects.some((p) => p.id === project)) project = "";
  const n = S.tasks.filter(stuck).length;
  document.title = n ? `(${n}) รอคุณ · stili` : "stili";
  render();
}

const stream = new EventSource("/api/stream");
stream.addEventListener("state", refresh);
stream.onopen = () => { if ($("error").textContent === OFFLINE) fail(""); refresh(); };
// EventSource ต่อใหม่เอง แค่บอกให้รู้ว่าตอนนี้กดอะไรไปก็ไม่ถึง
stream.onerror = () => fail(OFFLINE);
refresh();
