const $ = (id) => document.getElementById(id);
const STATE_TH = { busy: "กำลังทำ", idle: "ว่าง", waiting: "รอคุณตอบ", paused: "หยุดไว้ · รอข้อความถัดไป" };
const STATE_CLASS = { busy: "ok", waiting: "warn", paused: "warn" };
const TASK_MARK = { queued: "รอคิว", running: "กำลังทำ", done: "เสร็จ", pr: "เปิด PR แล้ว", escalated: "ต้องให้คนดู", stopped: "หยุด" };
const SESSION_TH = { busy: "กำลังทำ", idle: "ว่าง", waiting: "รอคุณตอบ" };

let S = { projects: [], teams: [], roles: [], tasks: [], running: {}, terminals: { sessions: [], questions: [] } };
let view = "tasks";
let selected = null;
let logs = [];

// สร้าง element ด้วย textContent เท่านั้น ข้อความจาก agent ไม่ถูกตีความเป็น HTML
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false && k !== ""));
  return el;
}

function fail(message) { $("error").textContent = message; $("error").hidden = !message; }
async function send(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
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

const clock = (ms) => new Date(ms).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });
const mark = (t) => (t.status === "queued" && t.waitUntil ? `รอ limit ถึง ${clock(t.waitUntil)}` : TASK_MARK[t.status]);
const projectName = (id) => S.projects.find((p) => p.id === id)?.name ?? "";
const visible = () => S.tasks.filter((t) => !$("project").value || t.projectId === $("project").value);
const current = () => S.tasks.find((x) => x.id === selected);
const options = (list, value) => {
  const el = list.map(([v, label]) => h("option", { value: v }, label));
  return (select) => {
    select.replaceChildren(...el);
    if (list.some(([v]) => v === value)) select.value = value;
  };
};

/* ---------- คำถามและคำขออนุมัติ ---------- */

function permissionBox(q, who, answer) {
  const why = h("input", { placeholder: "เหตุผลถ้าไม่อนุมัติ (ไม่บังคับ)", ariaLabel: "เหตุผลถ้าไม่อนุมัติ" });
  return h("div", { className: "ask" },
    h("b", { className: "warn" }, `${who} ขอใช้ ${q.tool}`),
    h("pre", {}, q.input.command ?? q.input.file_path ?? JSON.stringify(q.input, null, 2)),
    why,
    h("div", { className: "row" },
      h("button", { type: "button", className: "pri", onclick: () => answer({ allow: true }) }, "อนุมัติ"),
      h("button", { type: "button", onclick: () => answer({ allow: false, message: why.value }) }, "ไม่อนุมัติ")));
}

function choiceBox(q, who, answer) {
  const items = q.input.questions ?? [];
  const picked = items.map(() => new Set());
  const own = [];
  const blocks = items.map((item, i) => {
    own[i] = h("input", { placeholder: "ตอบเอง…", ariaLabel: "ตอบเอง" });
    const buttons = item.options.map((o) => h("button", { type: "button", className: "opt" }, o.label, h("span", { className: "m" }, o.description ?? "")));
    buttons.forEach((b, j) => {
      b.ariaPressed = "false";
      b.onclick = () => {
        const label = item.options[j].label;
        if (!item.multiSelect) picked[i].clear();
        picked[i].has(label) ? picked[i].delete(label) : picked[i].add(label);
        buttons.forEach((x, k) => (x.ariaPressed = String(picked[i].has(item.options[k].label))));
      };
    });
    return h("div", {}, h("p", {}, item.question), buttons, own[i]);
  });
  return h("div", { className: "ask" },
    h("b", { className: "warn" }, `${who} ถามคุณ`),
    blocks,
    h("div", { className: "row" }, h("button", { type: "button", className: "pri", onclick: () => {
      const answers = {};
      for (const [i, item] of items.entries()) {
        const value = own[i].value.trim() || [...picked[i]].join(", ");
        if (!value) return fail("ยังตอบไม่ครบ");
        answers[item.question] = value;
      }
      answer({ allow: true, answers });
    } }, "ส่งคำตอบ")));
}

const boxes = new Map();
/** คงกล่องเดิมไว้ ข้อความที่กำลังพิมพ์จะได้ไม่หายตอนหน้าจออัปเดต */
function askBox(q, who, path) {
  const key = `${path}:${q.id}`;
  if (!boxes.has(key)) {
    const answer = (a) => post(path, { id: q.id, ...a });
    boxes.set(key, (q.tool === "AskUserQuestion" ? choiceBox : permissionBox)(q, who, answer));
  }
  return boxes.get(key);
}
function fill(el, children) {
  if (children.length === el.children.length && children.every((c, i) => el.children[i] === c)) return;
  el.replaceChildren(...children);
}

/* ---------- แท็บทีม ---------- */

function card(t) {
  const waiting = S.running[t.id]?.questions.length;
  return h("button", { className: `task ${t.status}${t.id === selected ? " sel" : ""}`, onclick: () => open(t.id) },
    t.title,
    h("span", { className: "m" }, `${t.team.name} · ${projectName(t.projectId)} · ${mark(t)}`),
    waiting ? h("span", { className: "m warn" }, `รอคุณตอบ ${waiting} ข้อ`) : null);
}

function renderTasks() {
  const list = visible().slice().reverse();
  $("queue").replaceChildren(...(list.length ? list.map(card) : [h("p", { className: "m" }, "ยังไม่มีงาน กด + สั่งงาน")]));

  const asks = Object.entries(S.running).flatMap(([taskId, r]) => r.questions.map((q) => {
    const t = S.tasks.find((x) => x.id === taskId);
    const name = t?.team.members.find((m) => m.id === q.role)?.name ?? q.role;
    return askBox(q, `${name} (${t?.title})`, "/api/answer");
  }));
  fill($("questions"), asks);

  const t = current();
  $("say").hidden = !t || t.status === "queued";
  if (!t) {
    $("head").replaceChildren(h("p", { className: "m" }, "เลือกงานทางซ้าย"));
    $("members").replaceChildren();
    $("summary").replaceChildren();
    return;
  }
  renderHead(t);
  renderMembers(t);
  const live = !!S.running[t.id];
  $("msg").placeholder = live ? "ส่งข้อความแทรก" : "ส่งข้อความเพื่อทำต่อ";
  if ($("to").dataset.task !== t.id) {
    $("to").dataset.task = t.id;
    options(t.team.members.map((m) => [m.id, m.name]), t.team.members.find((m) => m.lead).id)($("to"));
  }
  const s = t.summary;
  $("summary").replaceChildren(s
    ? h("dl", {}, [["ตอนนี้ทำอะไร", s.doing], ["ผลลัพธ์", s.result], ["ลองแล้วไม่เวิร์ค", s.failed]].flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))
    : h("p", { className: "m" }, "ยังไม่มีสรุป (อัปเดตทุก 30 วินาที)"));
}

let headKey = "";
function renderHead(t) {
  const key = JSON.stringify([t.id, t.status, t.reason, t.prUrl, t.ws, t.round, t.plan, t.waitUntil]);
  if (key === headKey) return;
  headKey = key;
  const safeUrl = t.prUrl?.startsWith("https://") ? t.prUrl : null;
  const where = t.place === "folder" ? "โฟลเดอร์จริง" : t.ws?.branch ?? "worktree แยก";
  const rounds = t.status === "running" && t.team.members.length > 1 ? ` · รอบ ${t.round}/${t.team.maxRounds}` : "";
  const active = t.status === "running" || t.status === "queued";
  $("head").replaceChildren(...[
    h("h2", {}, t.title),
    h("span", { className: "m" }, `${mark(t)} · ${projectName(t.projectId)} · ${where}${rounds}${t.team.allowAll !== false ? " · allow all" : ""}`),
    safeUrl ? h("a", { href: safeUrl, target: "_blank", rel: "noopener noreferrer" }, "เปิด PR ใน GitHub") : null,
    t.reason ? h("p", { className: "bad" }, t.reason) : null,
    t.body ? h("details", {}, h("summary", {}, "รายละเอียดงาน"), h("pre", {}, t.body)) : null,
    t.plan ? h("details", { open: t.status === "running" }, h("summary", {}, `แผน (${t.plan.stories.length})`),
      h("ol", {}, t.plan.stories.map((s) => h("li", {}, s.title, h("span", { className: "m" }, `เกณฑ์ผ่าน: ${s.accept}`)))),
      t.plan.checks.length ? h("pre", {}, t.plan.checks.join("\n")) : null) : null,
    h("div", { className: "row" },
      active
        ? h("button", { onclick: () => post("/api/stop", { taskId: t.id }) }, "หยุดงาน")
        : h("button", { onclick: () => post("/api/requeue", { taskId: t.id }) }, "เริ่มใหม่ตั้งแต่ต้น"),
      !active && t.status !== "pr" && t.ws?.branch
        ? h("button", { onclick: () => post("/api/pr", { taskId: t.id }) }, "เปิด PR") : null),
  ].filter(Boolean));
}

/** คำสั่งแบบ JSON ของหัวหน้าทีม แสดงเป็นข้อความอ่านง่าย */
function readable(text, members) {
  return text.replace(/```json\s*\n([\s\S]*?)\n\s*```/g, (block, raw) => {
    try {
      const v = JSON.parse(raw);
      const name = (to) => members.find((m) => m.id === to || m.name === to)?.name ?? to;
      if (v.action === "plan") return `☰ แผน:\n${v.stories.map((x, i) => `${i + 1}. ${x.title}`).join("\n")}`;
      if (v.action === "dispatch") return v.tasks.map((x) => `→ ส่งให้ ${name(x.to)}: ${x.instructions}`).join("\n");
      if (v.action === "done") return `✓ ปิดงาน: ${v.summary}`;
      if (v.action === "escalate") return `! ส่งให้คนดู: ${v.reason}`;
    } catch {}
    return block;
  });
}

function renderMembers(t) {
  const run = S.running[t.id];
  const scroll = Object.fromEntries([...document.querySelectorAll(".log")].map((el) =>
    [el.dataset.key, el.scrollTop + el.clientHeight >= el.scrollHeight - 8 ? null : el.scrollTop]));
  $("members").replaceChildren(...t.team.members.map((m) => {
    const state = run?.agents[m.id] ?? "idle";
    const othersBusy = run && Object.entries(run.agents).some(([id, s]) => id !== m.id && s === "busy");
    const label = state === "idle" && m.lead && othersBusy ? "รอลูกทีม" : STATE_TH[state];
    const lines = logs.filter((e) => e.role === m.id && e.kind !== "state").slice(-80);
    const log = h("div", { className: "log" }, lines.length
      ? lines.map((e) => h("pre", { className: e.kind }, e.kind === "user" ? `คุณ: ${e.text}` : m.lead && e.kind === "text" ? readable(e.text, t.team.members) : e.text))
      : h("span", { className: "m" }, "ยังไม่มีความเคลื่อนไหว"));
    log.dataset.key = `${t.id}:${m.id}`;
    return h("div", { className: "agent" },
      h("div", { className: "bar" }, h("b", {}, m.name),
        h("span", { className: `m ${STATE_CLASS[state] ?? ""}` }, `${m.model} · ${label}`),
        h("span", { className: "sp" }),
        t.status !== "queued" ? h("button", { onclick: () => { $("to").value = m.id; $("msg").focus(); } }, "คุย") : null,
        run && state !== "idle" && state !== "paused" ? h("button", { onclick: () => post("/api/interrupt", { taskId: t.id, member: m.id }) }, "หยุด") : null),
      log);
  }));
  for (const el of document.querySelectorAll(".log")) el.scrollTop = scroll[el.dataset.key] ?? el.scrollHeight;
}

/* ---------- แท็บ Terminal ---------- */

const rows = new Map();
function sessionRow(s) {
  let row = rows.get(s.sessionId);
  if (!row) {
    const input = h("input", { required: true, placeholder: "ฝากข้อความ", ariaLabel: "ฝากข้อความ", autocomplete: "off" });
    row = { title: h("div", { className: "bar" }), info: h("div", {}), asks: h("div", {}), input };
    row.form = h("form", { className: "send", onsubmit: async (e) => {
      e.preventDefault();
      if (await post("/api/term/message", { sessionId: s.sessionId, text: input.value })) input.value = "";
    } }, input, h("button", { className: "pri" }, "ฝาก"));
    row.el = h("article", { className: "agent" }, row.title, h("div", { className: "body" }, row.info, row.asks, row.form));
    rows.set(s.sessionId, row);
  }
  const name = s.cwd.split("/").filter(Boolean).pop() || s.sessionId.slice(0, 8);
  row.title.replaceChildren(
    h("b", {}, name),
    h("span", { className: `m ${STATE_CLASS[s.status] ?? ""}` }, SESSION_TH[s.status] ?? "ไม่ทราบสถานะ"),
    h("span", { className: `m ${s.hooked ? "ok" : ""}` }, s.hooked ? "เชื่อมแล้ว" : "ยังไม่เชื่อม"),
    h("span", { className: "sp" }),
    h("span", { className: "m" }, s.kind === "background" ? "เบื้องหลัง" : "terminal"));
  row.info.replaceChildren(...[
    h("span", { className: "m" }, s.cwd),
    s.waitingFor ? h("p", { className: "warn" }, `claude กำลังรอ: ${s.waitingFor}`) : null,
    s.lastText ? h("pre", {}, s.lastText) : null,
    ...s.messages.map((m) => h("p", { className: "m" }, `${m.sent ? "ส่งแล้ว" : "รอส่ง"}: ${m.text}`)),
    s.hooked ? null : h("p", { className: "m" }, "จะเชื่อมเมื่อ session นี้ทำงานครั้งถัดไป ถ้าไม่เชื่อมให้เปิด session ใหม่หลังติดตั้ง plugin"),
  ].filter(Boolean));
  row.form.hidden = !s.hooked;
  fill(row.asks, S.terminals.questions.filter((q) => q.sessionId === s.sessionId).map((q) => askBox(q, name, "/api/term/answer")));
  return row.el;
}

function renderTerminals() {
  const list = S.terminals.sessions;
  for (const id of rows.keys()) if (!list.some((s) => s.sessionId === id)) rows.delete(id);
  const els = list.map(sessionRow);
  fill($("sessions"), els.length ? els : [h("p", { className: "m" }, "ไม่พบ session ที่เปิดอยู่")]);
}

/* ---------- โครงหน้า ---------- */

function render() {
  const keep = $("project").value;
  options([["", "ทุกโปรเจกต์"], ...S.projects.map((p) => [p.id, p.name])], keep)($("project"));
  const asking = S.terminals.questions.length;
  $("tabTerm").textContent = `Terminal ${S.terminals.sessions.length}${asking ? ` · รอคุณ ${asking}` : ""}`;
  const teamAsking = Object.values(S.running).reduce((n, r) => n + r.questions.length, 0);
  $("tabTasks").textContent = `ทีม${teamAsking ? ` · รอคุณ ${teamAsking}` : ""}`;
  $("tabTasks").ariaPressed = String(view === "tasks");
  $("tabTerm").ariaPressed = String(view === "terminals");
  $("tasks").hidden = view !== "tasks";
  $("terminals").hidden = view !== "terminals";
  view === "tasks" ? renderTasks() : renderTerminals();
}

let pending = null;
function schedule() { pending ??= setTimeout(() => { pending = null; render(); }, 100); }

async function refresh() {
  const r = await fetch("/api/state");
  if (!r.ok) return fail("สิทธิ์เข้าใช้หมดอายุ เปิดใหม่ด้วย /stili:web");
  S = await r.json();
  const waiting = Object.values(S.running).reduce((n, x) => n + x.questions.length, 0) + S.terminals.questions.length;
  document.title = waiting ? `(${waiting}) รอคุณตอบ · stili` : "stili";
  const live = new Set([
    ...Object.values(S.running).flatMap((x) => x.questions.map((q) => `/api/answer:${q.id}`)),
    ...S.terminals.questions.map((q) => `/api/term/answer:${q.id}`),
  ]);
  for (const key of boxes.keys()) if (!live.has(key)) boxes.delete(key);
  schedule();
}

async function open(id) {
  selected = id; logs = []; headKey = "";
  history.replaceState(null, "", id ? `#${id}` : "/");
  if (id) {
    const got = await (await fetch(`/api/log?task=${encodeURIComponent(id)}`)).json();
    if (selected !== id) return;
    logs = got;
  }
  render();
}

function show(next) {
  view = next;
  history.replaceState(null, "", next === "terminals" ? "#terminal" : selected ? `#${selected}` : "/");
  render();
}

$("tabTasks").onclick = () => show("tasks");
$("tabTerm").onclick = () => show("terminals");
$("project").onchange = render;
$("say").onsubmit = async (e) => {
  e.preventDefault();
  if (await post("/api/say", { taskId: selected, member: $("to").value, text: $("msg").value })) $("msg").value = "";
};

/* ---------- กล่องสั่งงานและโปรเจกต์ ---------- */

function placeFor(projectId) {
  const git = S.projects.find((p) => p.id === projectId)?.git !== false;
  $("placeTree").disabled = !git;
  if (!git) $("placeFolder").checked = true;
}
$("taskProject").onchange = () => placeFor($("taskProject").value);
$("addTask").onclick = () => {
  if (!S.projects.length) return fail("เพิ่มโปรเจกต์ก่อน");
  options(S.teams.map((t) => [t.id, `${t.name} (${t.members.length})`]), $("taskTeam").value)($("taskTeam"));
  options(S.projects.map((p) => [p.id, p.name]), $("project").value || $("taskProject").value)($("taskProject"));
  placeFor($("taskProject").value);
  $("taskDialog").returnValue = "";
  $("taskDialog").showModal();
};
$("taskDialog").onclose = async () => {
  if ($("taskDialog").returnValue !== "ok") return;
  const r = await send("/api/tasks", {
    projectId: $("taskProject").value, teamId: $("taskTeam").value, title: $("taskTitle").value, body: $("taskBody").value, interview: $("taskInterview").checked,
    place: $("placeFolder").checked ? "folder" : "worktree",
  });
  fail(r.error);
  if (!r.ok) return;
  $("taskTitle").value = $("taskBody").value = "";
  view = "tasks";
  open(r.data.id);
};
$("addProject").onclick = () => { $("projectDialog").returnValue = ""; $("projectDialog").showModal(); };
$("projectDialog").onclose = async () => {
  if ($("projectDialog").returnValue === "ok" && (await post("/api/projects", { path: $("path").value }))) $("path").value = "";
};

/* ---------- จัดการทีม ---------- */

let draft = null;
let confirmDelete = false;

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
  $("teamFinish").value = draft.finish;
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
  draft = found ? structuredClone(found) : { name: "", finish: "branch", maxRounds: 3, maxMinutes: 30, allowAll: true, verify: false, members: [{ name: "Agent", model: "sonnet", prompt: "", canEdit: true, lead: true }] };
  options([...S.teams.map((t) => [t.id, t.name]), ["", "+ ทีมใหม่"]], found?.id ?? "")($("teamPick"));
  $("teamError").textContent = "";
  renderDraft();
}

$("manage").onclick = () => { pickTeam(S.teams[0]?.id); $("teamDialog").showModal(); };
$("teamPick").onchange = () => pickTeam($("teamPick").value);
$("teamClose").onclick = () => $("teamDialog").close();
for (const [id, key] of [["teamName", "name"], ["teamFinish", "finish"], ["teamRounds", "maxRounds"], ["teamMinutes", "maxMinutes"]])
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

const stream = new EventSource("/api/stream");
stream.addEventListener("event", (e) => {
  const entry = JSON.parse(e.data);
  if (entry.taskId === selected) logs.push(entry);
  if (entry.kind === "state") refresh(); else schedule();
});
stream.addEventListener("state", refresh);
stream.addEventListener("question", refresh);
stream.onopen = refresh;

refresh().then(() => {
  const hash = location.hash.slice(1);
  if (hash === "terminal") show("terminals");
  else if (hash) open(hash);
});
