const $ = (id) => document.getElementById(id);
const PHASE = { backlog: "เก็บไว้", queued: "รอคิว", running: "กำลังทำ", done: "รอรีวิว", pr: "อยู่ใน PR รอคุณรีวิว", escalated: "ติดอยู่ รอคุณ", stopped: "หยุดแล้ว", closed: "เสร็จ" };
const STEP_MARK = { todo: "○", doing: "◐", done: "✓", failed: "✗" };
const COLUMNS = [
  { id: "todo", name: "รอทำ" },
  { id: "doing", name: "กำลังทำ" },
  { id: "review", name: "รอรีวิว" },
];

let S = { settings: {}, projects: [], teams: [], roles: [], tasks: [], running: {}, terminals: { sessions: [], questions: [] } };
/** โปรเจกต์ที่เลือก "" คือทั้งหมด */
let project = localStorage.getItem("stili.project") ?? "";
let selected = null;
let showDone = false;
let draft = null, confirmDelete = false;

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
const asking = (t) => (t.status !== "running" ? 0
  : t.session ? S.terminals.questions.filter((q) => q.sessionId === t.session).length : S.running[t.id]?.questions.length ?? 0);
const columnOf = (t) => (t.status === "backlog" || t.status === "queued" ? "todo" : t.status === "running" && !asking(t) ? "doing" : "review");
const stuck = (t) => t.status === "escalated" || t.status === "stopped" || asking(t) > 0;

/** บรรทัดเดียวบอกว่าการ์ดนี้เป็นอย่างไร */
function note(t) {
  if (asking(t)) return "ถามอยู่ ตอบด้วย stili asks";
  if (stuck(t)) return t.reason?.split("\n")[0] ?? PHASE[t.status];
  if (t.status === "running") return S.running[t.id]?.now ?? (t.session ? "ทำใน terminal" : "กำลังเริ่ม");
  if (t.status === "queued" && t.waitUntil) return `รอโควตาถึง ${new Date(t.waitUntil).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" })}`;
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
  $("batch").hidden = !rounds.length;
  $("batch").replaceChildren(...rounds);
}

/* ---------- แผงการ์ด ---------- */

const current = () => S.tasks.find((t) => t.id === selected);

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
    busy ? act("หยุด", () => post("/api/stop", { taskId: t.id })) : null,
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
    steps.length ? h("div", {}, h("h3", {}, "งานย่อย"), ...steps.map((s) => h("p", { className: `step ${s.status}` }, `${STEP_MARK[s.status]} ${s.title}`))) : null,
    t.ws?.branch ? h("p", { className: "m" }, `branch ${t.ws.branch}`) : null,
    block("คำสั่งงาน", t.body),
  ].filter(Boolean));
  $("say").hidden = ["queued", "backlog", "closed"].includes(t.status);
}

function open(id) {
  selected = id === selected ? null : id;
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
  if (await post("/api/say", { taskId: selected, text: $("msg").value })) $("msg").value = "";
};
$("closePanel").onclick = () => open(selected);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && selected && !$("teamDialog").open) open(selected); });

/* ---------- ทีมที่บันทึกไว้ ใช้ผ่าน /stili:run ---------- */

function memberFields(m, i) {
  const bind = (key, el, event = "oninput", read = (x) => x.value) => { el[event] = () => (m[key] = read(el)); return el; };
  const model = bind("model", h("input", { value: m.model, required: true }));
  model.setAttribute("list", "models");
  return h("fieldset", {},
    h("legend", {}, `สมาชิก ${i + 1}`),
    h("div", { className: "cols" },
      h("label", {}, "ชื่อ", bind("name", h("input", { value: m.name, required: true }))),
      h("label", {}, "model", model)),
    h("label", {}, "หน้าที่", bind("prompt", h("textarea", { value: m.prompt, rows: 3 }))),
    h("div", { className: "row" },
      h("label", { className: "inline" }, bind("canEdit", h("input", { type: "checkbox", checked: m.canEdit }), "onchange", (x) => x.checked), "แก้ไฟล์ได้"),
      h("label", { className: "inline" }, bind("reviewer", h("input", { type: "checkbox", checked: !!m.reviewer }), "onchange", (x) => x.checked), "ผู้ตรวจ"),
      h("label", { className: "inline" }, h("input", { type: "radio", name: "lead", checked: m.lead, onchange: () => draft.members.forEach((x) => (x.lead = x === m)) }), "หัวหน้า"),
      h("span", { className: "sp" }),
      h("button", { type: "button", onclick: () => { draft.members = draft.members.filter((x) => x !== m); if (m.lead && draft.members[0]) draft.members[0].lead = true; renderDraft(); } }, "ลบสมาชิก")));
}

function renderDraft() {
  $("teamName").value = draft.name;
  $("teamRounds").value = draft.maxRounds;
  $("teamMinutes").value = draft.maxMinutes;
  $("teamAllow").checked = draft.allowAll !== false;
  $("teamVerify").checked = !!draft.verify;
  $("teamMembers").replaceChildren(...draft.members.map(memberFields));
  options([["", "+ สมาชิกจากบทบาท"], ...S.roles.map((r) => [r.name, `${r.name} (${r.model})`])], "")($("addRole"));
  $("teamDelete").hidden = !draft.id;
  $("teamDelete").textContent = "ลบทีม";
  confirmDelete = false;
}

function pickTeam(id) {
  const found = S.teams.find((t) => t.id === id);
  draft = found ? structuredClone(found) : { name: "", finish: "pr", maxRounds: 3, maxMinutes: 30, allowAll: true, verify: false, members: [{ name: "Agent", model: "sonnet", prompt: "", canEdit: true, lead: true }] };
  options([...S.teams.map((t) => [t.id, t.name]), ["", "+ ทีมใหม่"]], found?.id ?? "")($("teamPick"));
  $("teamError").textContent = "";
  renderDraft();
}

$("manage").onclick = () => { pickTeam(S.teams[0]?.id); $("teamDialog").showModal(); };
$("teamPick").onchange = () => pickTeam($("teamPick").value);
$("teamClose").onclick = () => $("teamDialog").close();
for (const [id, key] of [["teamName", "name"], ["teamRounds", "maxRounds"], ["teamMinutes", "maxMinutes"]])
  $(id).onchange = () => (draft[key] = $(id).value);
$("addMember").onclick = () => {
  draft.members.push({ name: `สมาชิก ${draft.members.length + 1}`, model: "sonnet", prompt: "", canEdit: false, lead: !draft.members.length });
  renderDraft();
};
$("teamAllow").onchange = () => (draft.allowAll = $("teamAllow").checked);
$("teamVerify").onchange = () => (draft.verify = $("teamVerify").checked);
$("addRole").onchange = () => {
  const role = S.roles.find((r) => r.name === $("addRole").value);
  if (!role) return;
  let name = role.name;
  for (let n = 2; draft.members.some((m) => m.name === name); n++) name = `${role.name} ${n}`;
  draft.members.push({ ...role, name, lead: !draft.members.length });
  renderDraft();
};
$("teamForm").onsubmit = async (e) => {
  e.preventDefault();
  const r = await send("/api/teams", draft);
  if (r.ok) pickTeam(r.data.id);
  $("teamError").textContent = r.error || "บันทึกแล้ว";
  $("teamError").className = r.ok ? "ok" : "bad";
};
$("teamDelete").onclick = async () => {
  if (!confirmDelete) { confirmDelete = true; $("teamDelete").textContent = "กดอีกครั้งเพื่อลบ"; return; }
  const r = await send("/api/teams/delete", { id: draft.id });
  if (r.ok) pickTeam(S.teams[0]?.id);
  $("teamError").textContent = r.error;
  $("teamError").className = "bad";
};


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

// เวลาที่ใช้และคำสั่งที่รันอยู่เปลี่ยนโดยไม่มี event สถานะ
setInterval(() => { if (Object.keys(S.running).length && !document.hidden) refresh(); }, 3000);
const stream = new EventSource("/api/stream");
stream.addEventListener("state", refresh);
stream.addEventListener("question", refresh);
stream.onopen = () => { if ($("error").textContent === OFFLINE) fail(""); refresh(); };
// EventSource ต่อใหม่เอง แค่บอกให้รู้ว่าตอนนี้กดอะไรไปก็ไม่ถึง
stream.onerror = () => fail(OFFLINE);
refresh();
