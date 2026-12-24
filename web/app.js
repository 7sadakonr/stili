const $ = (id) => document.getElementById(id);
const STATE_TH = { busy: "กำลังทำ", idle: "ว่าง", waiting: "รอคุณตอบ", paused: "หยุดไว้ · รอข้อความถัดไป" };
const STATE_CLASS = { busy: "ok", waiting: "warn", paused: "warn" };
const TASK_MARK = { backlog: "เก็บไว้", queued: "รอคิว", running: "กำลังทำ", done: "รอรีวิว", pr: "เปิด PR แล้ว", escalated: "ต้องให้คนดู", stopped: "หยุด", closed: "เสร็จ" };
const PRIORITY = { 1: "ด่วน", 2: "สูง", 3: "ปกติ", 4: "ต่ำ" };
const STEP_MARK = { todo: "○", doing: "◐", done: "✓", failed: "✗" };
/** drop: สถานะที่ได้เมื่อลากการ์ดมาวาง */
const COLUMNS = [
  { id: "backlog", name: "Backlog", drop: "backlog" },
  { id: "todo", name: "Todo", drop: "queued" },
  { id: "doing", name: "กำลังทำ", drop: "running" },
  { id: "you", name: "รอคุณ", drop: "stopped" },
  { id: "review", name: "รีวิว", drop: "done" },
  { id: "done", name: "เสร็จ", drop: "closed" },
];
const SESSION_TH = { busy: "กำลังทำ", idle: "ว่าง", waiting: "รอคุณตอบ" };

let S = { settings: { teamSize: 3 }, projects: [], teams: [], roles: [], tasks: [], running: {}, terminals: { sessions: [], questions: [] } };
let view = "tasks";
/** โปรเจกต์ใน sidebar ที่เลือกอยู่ "" คือทุกโปรเจกต์ null คือยังไม่เลือก */
let project = localStorage.getItem("stili.project");
let selected = null;
let logs = [];
/** ลากการ์ดที่จบแล้วกลับมาทำต่อ: รอคำสั่งของการ์ดไหน */
let intent = null;
/** การ์ดใหม่ต่อจากงานที่ merge แล้ว */
let follows = null;

// สร้าง element ด้วย textContent เท่านั้น ข้อความจาก agent ไม่ถูกตีความเป็น HTML
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false && k !== ""));
  return el;
}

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

const clock = (ms) => new Date(ms).toLocaleTimeString("th-TH", { hour: "2-digit", minute: "2-digit" });
/** สถานะของโหมดรวมเป็น PR เดียว null คือแสดงตามสถานะปกติ */
const batchMark = (t) => (t.pending && t.status === "done" ? "รอรวมเข้า branch รวม"
  : t.batched && t.status === "pr" ? (t.batchPr ? "อยู่ใน PR รวม รอคุณ merge" : "รวมเข้า branch รวมแล้ว") : null);
const mark = (t) => (t.status === "queued" && t.waitUntil ? `รอ limit ถึง ${clock(t.waitUntil)}` : batchMark(t) ?? TASK_MARK[t.status]);
/** ลิงก์ที่มาจาก server รับเฉพาะ https */
const link = (url, label) => (url?.startsWith("https://") ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, label) : null);
const projectName = (id) => S.projects.find((p) => p.id === id)?.name ?? "";
const inProject = () => S.tasks.filter((t) => !project || t.projectId === project);
/** การ์ดบนบอร์ดหลังกรองด้วยช่องค้นหา */
const visible = () => {
  const q = $("search").value.trim().toLowerCase();
  return inProject().filter((t) => !q || `${t.key} ${t.title} ${t.body ?? ""}`.toLowerCase().includes(q));
};
const sessionOf = (t) => S.terminals.sessions.find((s) => s.sessionId === t.session);
const sessionName = (s) => s.name || s.cwd.split("/").filter(Boolean).pop() || s.sessionId.slice(0, 8);
/** คำถามที่ค้างของงาน ทั้งจากทีมของ stili และจาก claude ใน terminal */
const asksOf = (t) => (t.session ? (t.status === "running" ? S.terminals.questions.filter((q) => q.sessionId === t.session) : []) : S.running[t.id]?.questions ?? []);
/** สิ่งที่ claude ใน terminal ทำอยู่ตอนนี้ ที่ไม่ได้สั่งจากบอร์ด */
const liveSessions = () => S.terminals.sessions.filter((s) => (!project || s.projectId === project) && s.projectId
  && (s.working || s.status === "waiting") && !S.tasks.some((t) => t.session === s.sessionId && t.status === "running"));
const sessionColumn = (s) => (s.status === "waiting" || S.terminals.questions.some((q) => q.sessionId === s.sessionId) ? "you" : "doing");
const columnOf = (t) => t.status === "running" ? (asksOf(t).length ? "you" : "doing")
  : { backlog: "backlog", queued: "todo", escalated: "you", stopped: "you", done: "review", pr: "review", closed: "done" }[t.status];
/** ต้องเท่ากับระยะเวลา animation glow ใน style.css */
const BEAT = 2000;
/** บอร์ดสร้าง element ใหม่ทุก event จึงตั้งจังหวะจากนาฬิกากลาง แสงจะได้ไม่เริ่มใหม่จนกระตุก */
const glow = (el) => { el.style.setProperty("--beat", `-${Date.now() % BEAT}ms`); return el; };
const pulse = () => glow(h("i", { className: "pulse", ariaHidden: "true" }));
/** การ์ดที่กำลังทำจริง ไม่ใช่รอคุณตอบ และ terminal ยังไม่ปิด */
const isRunning = (t) => columnOf(t) === "doing" && !(t.session && !sessionOf(t));
const waitingOn = (t) => (t.blockedBy ?? []).map((id) => S.tasks.find((x) => x.id === id)).filter((x) => x && !(x.satisfied ?? x.status === "closed"));
/** เหตุผลที่ agent สั่งรอ ใช้ได้เฉพาะตอนที่การ์ดยังรอครบทุกรหัสนั้น ผู้ใช้เปลี่ยน "รองาน" แล้ว wait ที่ค้างอยู่ถือว่าเก่า */
const waitOf = (t) => (t.status === "queued" && t.wait?.for.every((key) => S.tasks.some((x) => x.key === key && t.blockedBy?.includes(x.id))) ? t.wait : null);
/** แถว subagent ของ claude ใน terminal */
const subRow = (a) => h("span", { className: `step ${a.status}` }, `${STEP_MARK[a.status]} ${a.title}`,
  a.status === "doing" && a.activity ? h("span", { className: "m" }, a.activity) : null);
const current = () => S.tasks.find((x) => x.id === selected);
const PERMIT_MARK = { allow: "✓", deny: "✗", ask: "?" };
const PERMIT_BY = { rule: "กฎ", ai: "AI", you: "คุณ" };
/** เครื่องหมายสถานะ แยก element ไว้ให้แผงลงสีเฉพาะเครื่องหมาย */
const stepMark = (status) => h("span", { className: "sm" }, `${STEP_MARK[status]} `);
/** งานใน terminal แบบ Orchestrator: worker ตามแผน และทีมย่อยใต้แต่ละตัว */
function tree(t) {
  const steps = t.steps ?? [];
  const passed = new Set(steps.filter((s) => s.status === "done").map((s) => s.id));
  const lead = t.status === "running" ? "doing" : passed.size && passed.size === steps.length ? "done" : "todo";
  return [
    h("span", { className: `step ${lead}` }, stepMark(lead), "Orchestrator", steps.length ? null : h("span", { className: "m" }, "กำลังวางแผน")),
    ...steps.map((s) => {
      const waiting = s.status === "todo" ? s.after.filter((id) => !passed.has(id)) : [];
      const note = waiting.length ? `รอ ${waiting.join(", ")}` : s.note?.split("\n")[0].slice(0, 60);
      return h("span", { className: `step worker ${s.status}` }, stepMark(s.status), `${s.id} ${s.title}`,
        h("span", { className: "m" }, [t.team.members.find((m) => m.id === s.id)?.model, note].filter(Boolean).join(" · ")),
        s.team?.length ? h("span", { className: "crew" }, s.team.map((a) => h("span", { className: `step ${a.status}`, title: a.title }, stepMark(a.status), a.role))) : null);
    }),
  ];
}
/** สรุปการตัดสินสิทธิ์บนการ์ด */
function shield(t) {
  const list = t.permissions ?? [];
  const asks = asksOf(t).length;
  if (!list.length) return null;
  const count = (behavior) => list.filter((p) => p.behavior === behavior).length;
  return h("span", { className: "m" }, `🛡 อนุมัติ ${count("allow")} · ปฏิเสธ ${count("deny")}${asks ? ` · รอคุณ ${asks}` : ""}`);
}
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
    q.note ? h("span", { className: "m" }, `Permission agent: ${q.note}`) : null,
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

/* ---------- บอร์ด ---------- */

let dragging = null;
const move = (taskId, to, before) => post("/api/tasks/move", { taskId, to, before });
const priorityTag = (t) => h("span", { className: `tag p${t.priority ?? 3}` }, PRIORITY[t.priority ?? 3]);
const OPENED = { goal: "AI เปิด · จากเป้าหมาย", found: "AI เปิด · เจอระหว่างทำ", terminal: "เปิดจาก terminal" };

async function moveCard(id, to, before) {
  const t = S.tasks.find((x) => x.id === id);
  if (!t) return;
  const r = await send("/api/tasks/move", { taskId: id, to, before });
  fail(r.error);
  if (!r.ok || !r.data.needsText) return;
  if (r.data.merged) {
    follows = { id, key: t.key, projectId: t.projectId };
    render();
    $("ctext").focus();
  } else {
    intent = { id, startNow: to === "running", reopen: t.status === "closed" };
    await open(id);
    $("msg").focus();
  }
}

/** ลำดับที่ควร merge และ PR ที่ชนกัน มีความหมายเมื่อรอ merge มากกว่าหนึ่งใบ */
function prNotes(t) {
  // การ์ดที่รวมแล้ว merge ทีเดียวผ่าน PR รวม ไม่มีลำดับของตัวเอง
  if (!t.pr || t.batched || S.tasks.filter((x) => x.projectId === t.projectId && x.pr && !x.batched).length < 2) return [];
  return [
    h("span", { className: "m" }, t.pr.order === 1 ? "① merge ใบนี้ก่อน" : `merge ลำดับ ${t.pr.order}`),
    ...t.pr.clash.map((c) => h("span", { className: "m warn" }, `ชนกับ ${c.key}: ${c.files.map((f) => f.split("/").pop()).join(", ")}`)),
  ];
}

function card(t) {
  const asks = asksOf(t).length;
  const blockers = waitingOn(t);
  const steps = t.steps ?? [];
  const note = asks ? `ถาม ${asks} ข้อ`
    : t.awaiting === "plan" ? "แผนพร้อม รอคุณกดทำ"
    : blockers.length ? `รอ ${blockers.map((b) => b.key).join(", ")}${waitOf(t) ? ` · ${waitOf(t).reason.split("\n")[0]}` : ""}`
    : t.hold && t.status === "backlog" ? "พักไว้ AI ไม่หยิบ"
    : t.status === "queued" && S.settings.run === "tabs" && !t.background && t.auto && !t.session
      && S.terminals.sessions.some((s) => s.worker && s.projectId === t.projectId) ? "รอคนงานว่าง"
    : t.session && t.status === "queued" ? "รอ claude ใน terminal ว่างและเชื่อมแล้ว"
    : t.status === "queued" && t.waitUntil ? mark(t)
    : ["escalated", "stopped"].includes(t.status) ? t.reason?.split("\n")[0]
    : batchMark(t) ? batchMark(t)
    : t.status === "pr" ? "อยู่ใน PR แล้ว รอคุณรีวิว"
    : t.status === "done" ? t.reason ?? (t.handoff && !t.manual ? "กำลังรวมเข้า PR" : t.ws?.branch ?? "ตรวจแล้วกดปิดงาน") : null;
  // งานเบื้องหลัง: บอกว่าตอนนี้ติดอยู่กับอะไร
  const now = t.status === "running" ? S.running[t.id]?.now : null;
  const calm = ["pr", "done", "queued", "backlog"].includes(t.status) && !asks;
  const term = t.session ? sessionOf(t) : null;
  const running = isRunning(t);
  const el = h("button", { className: `card${t.id === selected ? " sel" : ""}${running ? " run" : ""}`, onclick: () => open(t.id), draggable: true },
    h("span", { className: "line" }, h("span", { className: "m" }, t.key), (t.priority ?? 3) === 3 ? null : priorityTag(t)),
    running ? h("span", { className: "now" }, pulse(), "กำลังทำ") : null,
    h("span", { className: "title" }, t.title),
    ...(t.session && t.orchestrated ? tree(t) : []),
    ...(t.session && !t.orchestrated ? steps.map((s) => subRow({ ...s, activity: term?.agents.find((a) => a.id === s.id)?.activity })) : []),
    ...(!t.session && steps.length > 1 ? steps.map((s) => h("span", { className: `step ${s.status}` },
      `${STEP_MARK[s.status]} ${s.status === "doing" && s.slot ? `ลูกทีม ${s.slot} · ` : s.status === "todo" && t.status === "running" ? "รอคิว · " : ""}${s.title}`,
      h("span", { className: "m" }, t.team.members.find((m) => m.id === s.id)?.model))) : []),
    t.session ? h("span", { className: "m" }, `▸ terminal ${term ? sessionName(term) : "(ปิดแล้ว)"}`) : null,
    t.openedBy ? h("span", { className: "tag ai" }, OPENED[t.openedBy.kind]) : null,
    t.session && t.status === "running" ? stopButton("⏹ หยุด", () => post("/api/stop", { taskId: t.id })) : null,
    t.attachments?.length ? h("span", { className: "tag" }, `ไฟล์แนบ ${t.attachments.length}`) : null,
    shield(t),
    now ? h("span", { className: "m" }, `⏳ ${now}`) : null,
    t.retries ? h("span", { className: "m" }, `ลองใหม่เอง ${t.retries} ครั้ง`) : null,
    note ? h("span", { className: `m ${calm ? "" : "warn"}` }, note) : null,
    ...prNotes(t),
    !project ? h("span", { className: "m" }, projectName(t.projectId)) : null);
  el.ondragstart = (e) => { dragging = t.id; e.dataTransfer.setData("text/plain", t.id); };
  el.ondragend = () => { dragging = null; schedule(); };
  el.dataset.id = t.id;
  return running ? glow(el) : el;
}

/** การ์ดสดของ session ที่กำลังทำ ไม่ได้บันทึกเป็นงาน */
function liveCard(s) {
  const id = `s:${s.sessionId}`;
  const running = sessionColumn(s) === "doing";
  const el = h("button", { className: `card live${id === selected ? " sel" : ""}${running ? " run" : ""}`, onclick: () => open(id) },
    h("span", { className: "line" }, h("span", { className: "m" }, "▸ terminal"), h("span", { className: "tag" }, sessionName(s))),
    running ? h("span", { className: "now" }, pulse(), "กำลังทำ") : null,
    h("span", { className: "title" }, s.prompt ?? "กำลังทำงาน"),
    ...s.agents.map(subRow),
    s.status === "waiting" ? h("span", { className: "m warn" }, `รอคุณ: ${s.waitingFor ?? "ตอบใน terminal"}`) : null,
    !project ? h("span", { className: "m" }, projectName(s.projectId)) : null);
  el.dataset.id = id;
  return running ? glow(el) : el;
}

/** ช่องเพิ่มการ์ดเร็วบน Backlog สร้างครั้งเดียว ข้อความที่พิมพ์ค้างจะไม่หายตอนบอร์ดอัปเดต */
const quick = h("input", { className: "quick", placeholder: "+ เพิ่มลง Backlog แล้วกด Enter", ariaLabel: "เพิ่มการ์ดลง Backlog", autocomplete: "off" });
quick.onkeydown = async (e) => {
  if (e.key !== "Enter" || e.isComposing || !quick.value.trim()) return;
  e.preventDefault();
  const title = quick.value.trim();
  const projectId = target();
  if (!projectId) return fail("เพิ่มโปรเจกต์ก่อน");
  quick.value = "";
  if (!(await post("/api/tasks", { projectId, title, backlog: true }))) quick.value = title;
};

/** สร้างคอลัมน์ครั้งเดียว วาดใหม่เฉพาะการ์ด */
const columns = COLUMNS.map((c) => {
  const count = h("span", { className: "m" });
  const cards = h("div", { className: "cards" });
  const el = h("div", { className: "column" }, h("h2", {}, c.name, count), c.id === "backlog" ? quick : null, cards);
  el.ondragover = (e) => { if (dragging) { e.preventDefault(); el.classList.add("over"); } };
  el.ondragleave = (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("over"); };
  el.ondrop = (e) => {
    if (!dragging) return;
    e.preventDefault();
    el.classList.remove("over");
    const id = dragging;
    dragging = null;
    const before = e.target.closest(".card")?.dataset.id;
    if (before !== id) moveCard(id, c.drop, before);
    schedule();
  };
  return { ...c, el, count, cards };
});
$("board").append(...columns.map((c) => c.el));

function renderBoard() {
  // วาดใหม่ระหว่างลากจะทำให้การลากหลุด
  if (dragging) return;
  const focused = document.activeElement?.closest(".cards") ? document.activeElement.dataset.id : null;
  renderTerms();
  const list = visible();
  for (const c of columns) {
    const mine = list.filter((t) => columnOf(t) === c.id);
    if (c.id === "done" || c.id === "review") mine.sort((a, b) => b.createdAt - a.createdAt);
    const live = liveSessions().filter((s) => sessionColumn(s) === c.id);
    const scroll = c.cards.scrollTop;
    c.count.textContent = String(mine.length + live.length);
    // คอลัมน์ว่างแคบลง ยังลากการ์ดมาวางได้ Backlog ต้องกว้างเพราะมีช่องพิมพ์
    c.el.classList.toggle("empty", c.id !== "backlog" && !mine.length && !live.length);
    c.cards.replaceChildren(...[...live.map(liveCard), ...mine.map(card),
      !mine.length && c.id === "backlog" && !list.length && $("search").value ? h("p", { className: "m" }, "ไม่พบการ์ด กด Esc เพื่อล้างคำค้น") : null,
      !mine.length && c.id === "todo" && !list.length && !$("search").value ? h("p", { className: "m" }, "พิมพ์งานในช่องล่าง แล้ว AI จะหยิบไปทำ") : null].filter(Boolean));
    c.cards.scrollTop = scroll;
  }
  if (focused) document.querySelector(`#board .cards [data-id="${focused}"]`)?.focus();
}

/** claude แบบ terminal ของโปรเจกต์หนึ่ง */
const terminalsOf = (projectId) => S.terminals.sessions.filter((s) => s.projectId === projectId && s.kind !== "background");
const assignTo = (taskId, s) => post("/api/tasks/assign", { taskId, sessionId: s.sessionId });
const stopButton = (label, onclick) => h("span", {
  className: "stop", role: "button", tabIndex: 0,
  onclick: (e) => { e.stopPropagation(); onclick(); },
  onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); e.stopPropagation(); onclick(); } },
}, label);

/** แถบ terminal เหนือบอร์ด: ดูว่าใครทำอะไร สั่งหยุด และลากการ์ดมาสั่งงาน */
function renderTerms() {
  const list = project ? terminalsOf(project) : [];
  $("terms").hidden = !list.length;
  $("terms").replaceChildren(...(list.length ? [h("span", { className: "m" }, "ลากการ์ดมาวางเพื่อสั่งงาน")] : []), ...list.map((s) => {
    const task = S.tasks.find((t) => t.session === s.sessionId && t.status === "running");
    const linked = s.linked || s.hooked;
    const waiting = sessionColumn(s) === "you";
    const status = !linked ? "ยังไม่เชื่อม" : waiting ? "รอคุณตอบ" : task ? `กำลังทำ ${task.key}` : s.working ? "กำลังทำ" : "ว่าง";
    const running = linked && !waiting && !!(task || s.working);
    const el = h("div", { className: `term${linked ? "" : " off"}${running ? " run" : ""}` },
      h("button", { type: "button", onclick: () => open(task?.id ?? `s:${s.sessionId}`) }, running ? pulse() : null, `${running ? "" : s.working || task ? "● " : "○ "}${s.worker ? "คนงาน " : ""}${sessionName(s)} · ${status}`),
      task || s.working ? stopButton("⏹ หยุด", () => post("/api/term/stop", { sessionId: s.sessionId })) : null);
    el.ondragover = (e) => { if (dragging && linked) { e.preventDefault(); el.classList.add("over"); } };
    el.ondragleave = () => el.classList.remove("over");
    el.ondrop = (e) => {
      e.preventDefault();
      const id = dragging;
      dragging = null;
      if (id) assignTo(id, s).then(schedule);
    };
    return running ? glow(el) : el;
  }));
}

/* ---------- แผงรายละเอียด ---------- */

let tab = "summary";
const PANES = [["ptSummary", "paneSummary", "summary"], ["ptSteps", "paneSteps", "steps"], ["ptLog", "paneLog", "log"]];
/** สถานะพับ/กางที่ผู้ใช้กดไว้ของการ์ดที่เปิดอยู่ */
const folds = new Map();
function fold(key, label, openByDefault, ...kids) {
  const summary = h("summary", {}, label);
  const details = h("details", { open: folds.get(key) ?? openByDefault }, summary, ...kids);
  // ตอน onclick ค่า open ยังเป็นค่าก่อนกด
  summary.onclick = () => folds.set(key, !details.open);
  return details;
}
let headKey = "", summaryKey = "", stepsKey = "", permitsKey = "", membersKey = "";

/** ตั้งปุ่มแท็บและ pane ที่แสดง คืนชื่อแท็บที่แสดงจริง */
function renderTabs(t) {
  const steps = t.steps ?? [];
  $("ptSteps").hidden = !steps.length;
  $("ptSteps").textContent = `งานย่อย ${steps.filter((s) => s.status === "done").length}/${steps.length}`;
  const shown = tab === "steps" && !steps.length ? "summary" : tab;
  for (const [button, pane, name] of PANES) {
    $(button).ariaPressed = String(name === shown);
    $(pane).hidden = name !== shown;
  }
  return shown;
}

/** แผงของ session ใน terminal ใช้แถวเดียวกับแท็บ Terminal */
function renderSessionPanel(s) {
  for (const id of ["questions", "actions", "info", "steps", "permits", "members"]) $(id).replaceChildren();
  headKey = summaryKey = stepsKey = permitsKey = membersKey = "";
  lastLog = null;
  $("ptabs").hidden = $("panelFoot").hidden = $("say").hidden = $("hint").hidden = true;
  $("paneSummary").hidden = false;
  $("paneSteps").hidden = $("paneLog").hidden = true;
  $("head").replaceChildren(h("h2", { title: sessionName(s) }, sessionName(s)));
  fill($("summary"), [sessionRow(s)]);
}

function renderTasks() {
  renderBoard();
  const session = selected?.startsWith("s:") ? S.terminals.sessions.find((s) => `s:${s.sessionId}` === selected) : null;
  const t = current();
  $("panel").hidden = !t && !session;
  if (session) return renderSessionPanel(session);
  if (!t) return;

  // ต้องวัดก่อนวาดอะไรในแผง กล่องคำถามที่โผล่มาทำให้ log เตี้ยลง
  const stick = atBottom(lastLog);
  const asked = intent?.id === t.id;
  $("hint").hidden = !asked;
  $("hint").textContent = asked ? "พิมพ์ว่าจะให้ทำอะไรต่อ แล้วกดส่ง การ์ดจึงจะเริ่ม" : "";
  const closedForTalk = ["queued", "backlog", "closed"].includes(t.status) && !asked;
  $("say").hidden = closedForTalk;
  $("ptabs").hidden = false;
  $("panelFoot").hidden = closedForTalk && !asked;

  if (t.session) {
    const s = sessionOf(t);
    fill($("questions"), asksOf(t).map((q) => askBox(q, s ? sessionName(s) : "claude", "/api/term/answer")));
    $("msg").placeholder = t.status === "running" ? "ส่งข้อความถึง terminal" : "ส่งข้อความเพื่อทำต่อใน terminal";
    $("to").hidden = true;
  } else {
    $("to").hidden = false;
    fill($("questions"), asksOf(t).map((q) =>
      askBox(q, t.team.members.find((m) => m.id === q.role)?.name ?? q.role, "/api/answer")));
    const live = !!S.running[t.id];
    $("msg").placeholder = live ? "ส่งข้อความแทรก" : "ส่งข้อความเพื่อทำต่อ";
    // งานที่ AI จัดทีม ถ้าไม่ได้รันอยู่ Orchestrator เป็นคนรับข้อความ
    const to = t.auto && !live ? t.team.members.filter((m) => m.lead) : t.team.members.filter((m) => m.id !== "reviewer" || !t.auto);
    const key = `${t.id}:${to.map((m) => m.id)}`;
    if ($("to").dataset.key !== key) {
      const keep = $("to").dataset.key?.startsWith(`${t.id}:`) ? $("to").value : to.find((m) => m.lead)?.id;
      $("to").dataset.key = key;
      options(to.map((m) => [m.id, m.name]), keep)($("to"));
    }
  }

  const shown = renderTabs(t);
  renderHead(t);
  renderSummary(t);
  renderSteps(t);
  if (shown === "log") renderLog(t, stick);
  else lastLog = null;
}

function renderSummary(t) {
  const busy = !!t.session && t.status === "running" && sessionOf(t)?.prompt !== undefined;
  const key = JSON.stringify([t.id, !!t.session, t.summary, busy]);
  if (key === summaryKey) return;
  summaryKey = key;
  const s = t.summary;
  const parts = (t.session ? [["คำตอบล่าสุดจาก claude", s?.result]]
    : [["ตอนนี้ทำอะไร", s?.doing], ["ผลลัพธ์", s?.result], ["ลองแล้วไม่เวิร์ค", s?.failed]])
    .filter(([, v]) => v && v !== "-")
    .flatMap(([k, v]) => [h("h2", {}, k), h("p", { className: "text" }, v)]);
  if (busy) parts.unshift(h("p", { className: "m" }, "กำลังทำใน terminal"));
  $("summary").replaceChildren(...(parts.length ? parts
    : [h("p", { className: "m" }, t.session ? "ยังไม่มีคำตอบจาก claude" : "ยังไม่มีสรุป ดูสิ่งที่ agent ทำอยู่ได้ในแท็บคำสั่ง")]));
}

function renderSteps(t) {
  const steps = t.steps ?? [];
  const key = JSON.stringify([t.id, t.status, steps, t.team?.members]);
  if (key === stepsKey) return;
  stepsKey = key;
  if (!steps.length) return $("steps").replaceChildren();
  const name = (id) => steps.find((s) => s.id === id)?.title ?? id;
  const count = `${steps.filter((s) => s.status === "done").length}/${steps.length}`;
  const report = (s) => (s.report ? h("p", { className: "text" }, s.report) : null);
  if (t.session && t.orchestrated) {
    return $("steps").replaceChildren(h("h2", {}, `งานย่อย ${count}`), ...tree(t),
      h("ul", {}, steps.filter((s) => s.report).map((s) => h("li", { className: `step ${s.status}` }, stepMark(s.status), `${s.id} รายงาน`, report(s)))));
  }
  if (t.session) {
    return $("steps").replaceChildren(h("h2", {}, `subagent ${count}`),
      h("ul", {}, steps.map((s) => h("li", { className: `step ${s.status}` }, stepMark(s.status), s.title, report(s)))));
  }
  const line = (text) => h("span", { className: "m" }, text);
  $("steps").replaceChildren(h("h2", {}, `งานย่อย ${count}`),
    h("ul", {}, steps.map((s) => h("li", { className: `step ${s.status}` },
      stepMark(s.status), s.title,
      line(s.status === "doing" && s.slot ? `ลูกทีม ${s.slot}` : s.id),
      line(`เกณฑ์ผ่าน: ${s.accept}`),
      s.after.length ? line(`รอ ${s.after.map(name).join(", ")}`) : null,
      s.attempts ? line(`ไม่ผ่าน ${s.attempts} ครั้ง`) : null))));
}

function renderPermits(t) {
  const permits = t.permissions ?? [];
  const key = JSON.stringify([t.id, permits]);
  if (key === permitsKey) return;
  permitsKey = key;
  $("permits").replaceChildren(...(permits.length ? [fold("permits", `สิทธิ์ที่ตัดสินแล้ว ${permits.length}`, false,
    h("ul", { className: "permits" }, permits.slice(-30).reverse().map((p) => h("li", { className: `step ${p.behavior === "allow" ? "done" : "failed"}` },
      `${PERMIT_MARK[p.behavior]} ${p.agent} · ${p.what}`, h("span", { className: "m" }, `${PERMIT_BY[p.by]}: ${p.reason}`)))))] : []));
}

/** หัวการ์ด แถวปุ่มหลัก และข้อมูลประกอบในแท็บสรุป */
function renderHead(t) {
  const others = S.tasks.filter((x) => x.projectId === t.projectId && x.id !== t.id && x.status !== "closed");
  const clis = terminalsOf(t.projectId);
  const owner = S.projects.find((p) => p.id === t.projectId);
  const batching = owner?.batching === true;
  const pending = waitingOn(t);
  const wait = waitOf(t);
  const waitText = wait ? `รอ ${(pending.length ? pending.map((x) => x.key) : wait.for).join(", ")} แล้วจะทำต่อเอง: ${wait.reason}` : null;
  const column = columnOf(t);
  const key = JSON.stringify([t, column, projectName(t.projectId), others.map((x) => x.id), waitText, !!S.running[t.id], clis.map((s) => [s.sessionId, sessionName(s)]), batching, owner?.batch]);
  if (key === headKey) return;
  headKey = key;
  const batchLink = link(t.batchPr, "เปิด PR รวมใน GitHub");
  const where = t.place === "folder" ? "โฟลเดอร์จริง" : t.ws?.branch ?? "worktree แยก";
  const rounds = !t.auto && t.status === "running" && t.team.members.length > 1 ? ` · รอบ ${t.round}/${t.team.maxRounds}` : "";
  const busy = !!S.running[t.id] || t.status === "running";
  const moveTo = h("select", { ariaLabel: "ย้ายไปคอลัมน์", onchange: () => { if (moveTo.value) moveCard(t.id, moveTo.value); headKey = ""; } });
  options([["", "ย้ายไป…"], ...COLUMNS.filter((c) => c.id !== column).map((c) => [c.drop, c.name])], "")(moveTo);
  const waiting = ["backlog", "queued"].includes(t.status);
  const act = (label, onclick, className = "") => h("button", { type: "button", onclick, className }, label);

  const priority = h("select", { ariaLabel: "ความสำคัญ", onchange: () => post("/api/tasks/update", { taskId: t.id, priority: priority.value }) });
  options(Object.entries(PRIORITY), String(t.priority ?? 3))(priority);
  const blocker = h("select", { ariaLabel: "รองาน", onchange: () => post("/api/tasks/update", { taskId: t.id, blockedBy: blocker.value ? [blocker.value] : [] }) });
  // ตัวเลือกเลือกได้ใบเดียว การ์ดที่รอหลายใบจึงมีตัวเลือกปัจจุบันที่บอกครบทุกรหัส ซึ่งไม่ถูกส่งกลับไปเขียนทับ
  const many = t.blockedBy?.length > 1;
  options([["", "ไม่ต้องรองานอื่น"],
    ...(many && pending.length > 1 ? [["*", `รอ ${pending.map((x) => x.key).join(", ")}`]] : []),
    ...others.map((x) => [x.id, `รอ ${x.key} ${x.title}`])],
  many ? (pending.length > 1 ? "*" : pending[0]?.id ?? "") : t.blockedBy?.[0] ?? "")(blocker);

  const gone = !!t.session && !sessionOf(t);
  const assignable = clis.length && !S.running[t.id] && t.status !== "closed" && (t.status !== "running" || gone);
  const who = h("select", { ariaLabel: "ส่งให้ claude ตัวไหน", onchange: () => { if (who.value) assignTo(t.id, clis.find((s) => s.sessionId === who.value)); headKey = ""; } });
  if (assignable) options([["", "ส่งให้ terminal…"], ...clis.map((s) => [s.sessionId, `terminal: ${sessionName(s)}`])], "")(who);

  $("head").replaceChildren(
    h("div", { className: "meta" },
      h("span", { className: "m" }, t.key),
      h("span", { className: `pill ${column}` }, mark(t)),
      h("span", { className: "m" }, projectName(t.projectId))),
    h("h2", { title: t.title }, t.title));

  const buttons = [
    t.awaiting === "plan" ? act("ทำตามแผน", () => moveCard(t.id, "running"), "pri") : null,
    t.status === "backlog" ? act("ให้ AI ทำเลย", () => moveCard(t.id, "queued"), "pri") : null,
    t.status === "backlog" && t.hold ? act("ให้ AI หยิบได้", () => post("/api/tasks/update", { taskId: t.id, hold: false })) : null,
    busy || t.status === "queued" ? act("หยุดงาน", () => post("/api/stop", { taskId: t.id })) : null,
    !busy && ["done", "pr", "escalated", "stopped"].includes(t.status) ? act("ปิดงาน (เสร็จ)", () => move(t.id, "closed"), t.status === "done" && !t.pending ? "pri" : "") : null,
    link(t.prUrl, "เปิด PR ใน GitHub"),
    batchLink,
  ].filter(Boolean);
  $("actions").replaceChildren(...[
    buttons.length ? h("div", { className: "row" }, buttons) : null,
    t.reason ? h("p", { className: `text ${t.status === "done" || t.awaiting || t.status === "closed" ? "m" : "bad"}` }, t.reason) : null,
    waitText ? h("p", { className: "text m" }, waitText) : null,
    // ยังไม่มี PR หรือไม่มี remote ต้องรู้ชื่อ branch ที่งานเข้าไปอยู่
    !batchLink && t.batched && owner?.batch?.id === t.batched.id ? h("span", { className: "m" }, `branch รวม: ${owner.batch.branch}`) : null,
    t.openedBy ? h("span", { className: "m" }, `${OPENED[t.openedBy.kind]}${t.openedBy.task ? ` (${S.tasks.find((x) => x.id === t.openedBy.task)?.key ?? ""})` : ""}`) : null,
  ].filter(Boolean));

  $("info").replaceChildren(...[
    t.attachments?.length ? h("div", { className: "chips" }, t.attachments.map((f) => chip(t.projectId, f.path.split("/").pop(), f.name))) : null,
    t.body ? fold("body", t.adopted ? "คำสั่งที่พิมพ์" : "รายละเอียดงาน", !!t.adopted, h("p", { className: "text" }, t.body)) : null,
    t.plan ? fold("plan", `แผน (${t.plan.stories.length})`, t.status === "running",
      h("ol", {}, t.plan.stories.map((s) => h("li", {}, s.title, h("span", { className: "m" }, `เกณฑ์ผ่าน: ${s.accept}`)))),
      t.plan.checks.length ? h("pre", {}, t.plan.checks.join("\n")) : null) : null,
    t.results?.length ? fold("results", "ผลตรวจที่ stili รันเอง", false, h("pre", {}, t.results.join("\n"))) : null,
    fold("manage", "จัดการการ์ด", waiting,
      h("div", { className: "row" },
        moveTo,
        assignable ? who : null,
        waiting ? [priority, blocker] : null,
        t.status === "queued" ? act("เก็บไว้ Backlog", () => move(t.id, "backlog")) : null,
        !busy && !waiting ? act("เริ่มใหม่ตั้งแต่ต้น", () => post("/api/requeue", { taskId: t.id })) : null),
      h("span", { className: "m" }, t.session
        ? `claude ใน terminal (${t.adopted ? "สิทธิ์ตามที่ตั้งใน terminal" : "Permission agent ตัดสินสิทธิ์"})`
        : `${t.team.name} · ${where}${rounds}${t.team.allowAll !== false ? " · allow all" : ""}`)),
  ].filter(Boolean));
}

/** คำสั่งแบบ JSON ของหัวหน้าทีม แสดงเป็นข้อความอ่านง่าย */
function readable(text, members) {
  return text.replace(/```json\s*\n([\s\S]*?)\n\s*```/g, (block, raw) => {
    try {
      const v = JSON.parse(raw);
      const name = (to) => members.find((m) => m.id === to || m.name === to)?.name ?? to;
      if (v.action === "plan") return `☰ แผน:\n${v.stories.map((x, i) => `${i + 1}. ${x.title}`).join("\n")}`;
      if (v.action === "assign") return `☰ แบ่งงาน:\n${v.tasks.map((x) => `→ ${x.title}`).join("\n")}`;
      if (v.action === "cards") return `☰ เปิดการ์ด:\n${v.cards.map((x) => `→ ${x.title}`).join("\n")}`;
      if (v.action === "needs_info") return `? ขอข้อมูลเพิ่ม:\n${v.questions.join("\n")}`;
      if (v.action === "dispatch") return v.tasks.map((x) => `→ ส่งให้ ${name(x.to)}: ${x.instructions}`).join("\n");
      if (v.action === "done") return `✓ ปิดงาน: ${v.summary}`;
      if (v.action === "escalate") return `! ส่งให้คนดู: ${v.reason}`;
      if (v.action === "wait") return `⏸ รอการ์ด ${v.for.join(", ")}: ${v.reason}`;
    } catch {}
    return block;
  });
}

const TOOL_TH = { Bash: "คำสั่ง", Read: "อ่าน", Edit: "แก้ไฟล์", Write: "เขียนไฟล์" };
const PATH_TOOLS = ["Read", "Edit", "Write"];
/** agent ที่แสดงอยู่ agentPicked คือผู้ใช้เลือกเอง */
let agent = null, agentPicked = false;
/** กล่อง log ที่แสดงอยู่ null คือเพิ่งเปิดแท็บ */
let lastLog = null;
const logBoxes = new Map();
const entries = new WeakMap();
const agentRow = h("div", { className: "agents" });
const agentBar = h("div", { className: "agentbar" });
const logHolder = h("div", { className: "logbox" });
const sessionNote = h("p", { className: "m" }, "คำสั่งทั้งหมดดูได้ใน terminal");
const atBottom = (el) => !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 8;

/** หนึ่ง event ใน log คำสั่ง ผลลัพธ์ และข้อความ หน้าตาต่างกัน */
function drawEntry(e, m, members) {
  if (e.kind === "tool") {
    const cut = e.text.indexOf("  ");
    const name = cut < 0 ? e.text : e.text.slice(0, cut);
    const value = cut < 0 ? "" : e.text.slice(cut + 2);
    const path = PATH_TOOLS.includes(name);
    return h("div", { className: "entry tool" }, h("span", { className: "who" }, TOOL_TH[name] ?? name),
      value ? h("pre", { title: path ? value : "" }, path ? value.replace(/^.*\/\.stili\/worktrees\/[^/]+\//, "") : value) : null);
  }
  if (e.kind === "output") {
    if (!e.text.trim()) return h("div", { className: "entry output m" }, "ไม่มีผลลัพธ์");
    if (e.text.startsWith("stili ปฏิเสธ") || e.text.startsWith("ไม่ผ่านครั้งที่")) return h("pre", { className: "entry bad" }, e.text);
    const lines = e.text.trimEnd().split("\n");
    return h("details", { className: "entry output" },
      h("summary", {}, `ผลลัพธ์ ${lines.length} บรรทัด · ${lines.at(-1).trim().slice(0, 80)}`),
      h("pre", {}, e.text));
  }
  const user = e.kind === "user";
  return h("div", { className: `entry ${user ? "user" : "say"}` }, h("span", { className: "who" }, user ? "คุณ" : m.name),
    h("p", { className: "text" }, !user && m.lead ? readable(e.text, members) : e.text));
}

function renderLog(t, stick) {
  renderPermits(t);
  if (t.session) {
    lastLog = null;
    return fill($("members"), [sessionNote]);
  }
  fill($("members"), [agentRow, agentBar, logHolder]);
  const run = S.running[t.id];
  // ทีมที่ AI จัดมีได้หลายตัว แสดงเฉพาะที่เคยทำงานหรือกำลังทำ
  const shown = t.auto ? t.team.members.filter((m) => m.lead || run?.agents[m.id] && run.agents[m.id] !== "idle" || logs.some((e) => e.role === m.id)) : t.team.members;
  const stateOf = (m) => run?.agents[m.id] ?? "idle";
  const labelOf = (m) => (stateOf(m) === "idle" && m.lead && run && Object.entries(run.agents).some(([id, s]) => id !== m.id && s === "busy")
    ? "รอลูกทีม" : STATE_TH[stateOf(m)]);
  // ยังไม่ได้เลือกเอง ตามตัวที่กำลังทำ แต่ไม่สลับหนีตอนผู้ใช้กำลังอ่าน
  const reading = lastLog && (!stick || lastLog.querySelector("details[open]"));
  if (!shown.some((m) => m.id === agent) || (!agentPicked && !reading))
    agent = (shown.find((m) => stateOf(m) === "busy") ?? shown.find((m) => m.lead) ?? shown[0])?.id;
  const m = shown.find((x) => x.id === agent);
  if (!m) return;

  const key = JSON.stringify([t.id, t.status, !!run, agent, shown.map((x) => [x.id, x.name, x.model, stateOf(x), labelOf(x)])]);
  if (key !== membersKey) {
    membersKey = key;
    const focused = agentRow.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    agentRow.replaceChildren(...shown.map((x) => {
      const b = h("button", { type: "button", className: "tab", onclick: () => { agent = x.id; agentPicked = true; render(); } },
        h("b", {}, x.name), h("span", { className: `m ${STATE_CLASS[stateOf(x)] ?? ""}` }, stateOf(x) === "busy" ? pulse() : null, labelOf(x)));
      b.ariaPressed = String(x.id === agent);
      b.dataset.id = x.id;
      return b;
    }));
    if (focused) [...agentRow.children].find((b) => b.dataset.id === focused)?.focus();
    agentBar.replaceChildren(...[
      h("span", { className: "m" }, m.model),
      h("span", { className: "sp" }),
      t.status !== "queued" ? h("button", { type: "button", onclick: () => { $("to").value = m.id; $("msg").focus(); } }, "คุย") : null,
      run && stateOf(m) !== "idle" && stateOf(m) !== "paused" ? h("button", { type: "button", onclick: () => post("/api/interrupt", { taskId: t.id, member: m.id }) }, "หยุด") : null,
    ].filter(Boolean));
  }

  const boxKey = `${t.id}:${m.id}`;
  let box = logBoxes.get(boxKey);
  if (!box) {
    logBoxes.set(boxKey, box = h("div", { className: "log" }));
    box.none = h("span", { className: "m" }, "ยังไม่มีความเคลื่อนไหว");
  }
  const down = box !== lastLog || stick;
  fill(logHolder, [box]);
  const want = logs.filter((e) => e.role === m.id && e.kind !== "state").slice(-80).map((e) => {
    if (!entries.has(e)) entries.set(e, drawEntry(e, m, t.team.members));
    return entries.get(e);
  });
  if (!want.length) want.push(box.none);
  // แตะเฉพาะตัวที่เปลี่ยน details ที่เปิดไว้ focus และ scroll จะได้ไม่หาย
  const keep = new Set(want);
  for (const el of [...box.children]) if (!keep.has(el)) el.remove();
  want.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] ?? null); });
  if (down) box.scrollTop = box.scrollHeight;
  lastLog = box;
}

/* ---------- แท็บ Terminal ---------- */

const rows = new Map();
function sessionRow(s) {
  let row = rows.get(s.sessionId);
  if (!row) {
    const input = h("input", { required: true, placeholder: "ฝากข้อความ", ariaLabel: "ฝากข้อความ", autocomplete: "off" });
    const accepts = h("input", { type: "checkbox", onchange: () => post("/api/term/accept", { sessionId: s.sessionId, accepts: accepts.checked }) });
    row = { title: h("div", { className: "bar" }), info: h("div", {}), asks: h("div", {}), input, accepts };
    row.toggle = h("label", { className: "m" }, accepts, " รับงานจากบอร์ด");
    row.form = h("form", { className: "send", onsubmit: async (e) => {
      e.preventDefault();
      if (await post("/api/term/message", { sessionId: s.sessionId, text: input.value })) input.value = "";
    } }, input, h("button", { className: "pri" }, "ฝาก"));
    row.el = h("article", { className: "agent" }, row.title, h("div", { className: "body" }, row.info, row.asks, row.toggle, row.form));
    rows.set(s.sessionId, row);
  }
  const name = s.cwd.split("/").filter(Boolean).pop() || s.sessionId.slice(0, 8);
  // hook รู้ก่อนรายการจาก claude agents ที่อ่านทุก 3 วินาที
  const status = sessionColumn(s) === "you" ? "waiting" : s.working ? "busy" : s.status;
  row.title.replaceChildren(
    h("b", {}, name),
    h("span", { className: `m ${STATE_CLASS[status] ?? ""}` }, status === "busy" ? pulse() : null, SESSION_TH[status] ?? "ไม่ทราบสถานะ"),
    h("span", { className: `m ${s.linked || s.working ? "ok" : ""}` }, s.linked ? "เชื่อมแล้ว รับได้ทันที" : s.hooked ? "เชื่อมแล้ว" : "ยังไม่เชื่อม"),
    h("span", { className: "sp" }),
    h("span", { className: "m" }, s.kind === "background" ? "เบื้องหลัง" : "terminal"));
  row.info.replaceChildren(...[
    h("span", { className: "m" }, s.cwd),
    s.waitingFor ? h("p", { className: "warn" }, `claude กำลังรอ: ${s.waitingFor}`) : null,
    s.prompt ? h("p", {}, `คุณสั่ง: ${s.prompt}`) : null,
    ...s.agents.map(subRow),
    s.lastText ? h("pre", {}, s.lastText) : null,
    ...s.messages.map((m) => h("p", { className: "m" }, `${m.sent ? "ส่งแล้ว" : "รอส่ง"}: ${m.text}`)),
    s.hooked ? null : h("p", { className: "m" }, "ยังไม่เชื่อม: สั่ง /reload-plugins ใน terminal นั้นแล้วพิมพ์อะไรก็ได้หนึ่งครั้ง หรือเปิดใหม่"),
  ].filter(Boolean));
  row.form.hidden = !s.hooked;
  row.accepts.checked = s.accepts;
  row.toggle.hidden = s.kind !== "interactive";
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

function choose(id) {
  project = id;
  localStorage.setItem("stili.project", id);
  if (selected && id && current()?.projectId !== id) open(null);
  view = "tasks";
  render();
}

function projectItem(p) {
  const tasks = S.tasks.filter((t) => !p.id || t.projectId === p.id);
  const asking = tasks.filter((t) => columnOf(t) === "you").length;
  const open = tasks.filter((t) => t.status !== "closed").length;
  const busy = p.busy || tasks.some(isRunning);
  const dot = p.id ? h("i", { className: `dot ${busy ? "busy" : p.sessions ? "on" : ""}` }) : null;
  if (dot && busy) glow(dot);
  const el = h("button", { type: "button", className: "item", onclick: () => choose(p.id), title: p.path ? `${p.path}\nclaude เปิดอยู่ ${p.sessions} session` : "" },
    dot, h("span", {}, p.name),
    asking ? h("small", { className: "warn", ariaLabel: `รอคุณ ${asking} งาน` }, `! ${asking}`) : null,
    h("small", { ariaLabel: `ยังไม่เสร็จ ${open} งาน` }, open ? String(open) : ""));
  el.ariaCurrent = p.id === project ? "page" : null;
  el.dataset.id = p.id;
  return el;
}

let sideKey = "";
function renderProjects() {
  const byName = [...S.projects].sort((a, b) => a.name.localeCompare(b.name));
  const inCli = byName.filter((p) => p.sessions);
  const rest = byName.filter((p) => !p.sessions);
  // ครั้งแรก หรือโปรเจกต์ที่จำไว้หายไป: เลือกตัวที่เปิดอยู่
  if (S.projects.length && (project === null || (project && !S.projects.some((p) => p.id === project))))
    project = (inCli[0] ?? byName[0]).id;
  const chosen = S.projects.find((p) => p.id === project);
  $("title").textContent = view === "terminals" ? "Terminal" : chosen?.name ?? (S.projects.length ? "ทุกโปรเจกต์" : "stili");
  $("path").textContent = view === "terminals" ? "" : chosen?.path ?? "";

  const key = JSON.stringify([project, S.projects, S.tasks.map((t) => [t.projectId, t.status, columnOf(t), isRunning(t)])]);
  if (key === sideKey) return;
  sideKey = key;
  const focused = $("projects").contains(document.activeElement) ? document.activeElement.dataset.id : null;
  const group = (name, list) => (list.length ? [h("h2", {}, name), ...list.map(projectItem)] : []);
  $("projects").replaceChildren(...group("เปิดอยู่ใน CLI", inCli), ...group("อื่น ๆ", rest),
    ...(S.projects.length > 1 ? [h("hr"), projectItem({ id: "", name: "ทุกโปรเจกต์" })] : []),
    ...(S.projects.length ? [] : [h("p", { className: "m" }, "เปิด claude ใน git repo แล้วโปรเจกต์จะขึ้นที่นี่เอง")]));
  if (focused !== null) $("projects").querySelector(`[data-id="${focused}"]`)?.focus();
}

function renderControls() {
  const size = $("teamSize");
  if (!size.options.length) options(Array.from({ length: 8 }, (_, i) => [String(i + 1), `${i + 1} คน`]), "3")(size);
  if (document.activeElement !== size) size.value = String(S.settings.teamSize);
  const judge = $("permissionModel");
  if (!judge.options.length) options(["haiku", "sonnet", "opus"].map((m) => [m, m]), "haiku")(judge);
  if (document.activeElement !== judge) judge.value = S.settings.permissionModel;
  const chosen = S.projects.find((p) => p.id === project);
  $("autoPickRow").hidden = !chosen || view !== "tasks";
  $("autoPick").checked = chosen?.autoPick !== false;
  const noGit = $("autoPickRow").hidden || chosen.git === false;
  // server ที่ยังไม่ restart ไม่ส่ง batching มา จึงไม่แสดงสวิตช์ที่ใช้ไม่ได้
  $("batchingRow").hidden = noGit || typeof chosen.batching !== "boolean";
  $("batching").checked = chosen?.batching === true;
  // เปิดรวม PR แล้วสวิตช์ตามแก้ PR ไม่มีผล
  $("keepUpRow").hidden = noGit || chosen.batching === true;
  $("keepUp").checked = chosen?.keepUp !== false;
  renderBatch(chosen);
}

let batchKey = "";
/** PR รวมและปัญหาของรอบ ของโปรเจกต์ที่เลือกอยู่ */
function renderBatch(chosen) {
  const { branch, prUrl, error } = chosen?.batch ?? {};
  const key = JSON.stringify([branch, prUrl, error, chosen?.id, S.tasks.map((t) => [t.batched?.id, t.pending, t.status])]);
  // ไม่วาดซ้ำถ้าไม่เปลี่ยน focus บนลิงก์จะได้ไม่หลุด
  if (key === batchKey) return;
  batchKey = key;
  const mine = S.tasks.filter((t) => t.projectId === chosen?.id);
  const count = mine.filter((t) => t.batched && t.status === "pr").length, waiting = mine.filter((t) => t.pending).length;
  const parts = [link(prUrl, "รีวิว PR รวมใน GitHub") ?? (branch ? h("span", { className: "m" }, `branch รวม: ${branch}`) : null),
    branch ? h("span", { className: "m" }, `รวมแล้ว ${count} ใบ${waiting ? ` · รอรวม ${waiting}` : ""} · ${prUrl ? "PR พร้อมรีวิว" : "กำลังเปิด PR"}`) : null,
    error ? h("span", { className: "bad" }, `รวมงาน: ${error}`) : null].filter(Boolean);
  $("batch").hidden = !parts.length;
  $("batch").replaceChildren(...parts);
}
$("permissionModel").onchange = () => post("/api/settings", { permissionModel: $("permissionModel").value });
$("unattended").onchange = () => post("/api/settings", { unattended: $("unattended").checked });
$("allowAll").onchange = () => post("/api/settings", { allowAll: $("allowAll").checked });
$("teamSize").onchange = () => post("/api/settings", { teamSize: Number($("teamSize").value) });
$("batching").onchange = () => post("/api/settings", { projectId: project, batching: $("batching").checked });
$("keepUp").onchange = () => post("/api/settings", { projectId: project, keepUp: $("keepUp").checked });
$("autoPick").onchange = () => post("/api/settings", { projectId: project, autoPick: $("autoPick").checked });

function render() {
  $("allowAll").checked = S.settings.allowAll === true;
  $("unattended").checked = S.settings.unattended === true;
  const count = (f) => S.tasks.filter((t) => (!project || t.projectId === project) && f(t)).length;
  $("tally").textContent = `รอรีวิว ${count((t) => t.status === "pr" || t.status === "done")} · กำลังทำ ${count((t) => t.status === "running" || t.status === "queued")} · รอคุณ ${count((t) => t.status === "escalated" || asksOf(t).length > 0)}`;
  renderProjects();
  renderControls();
  renderComposer();
  const asking = S.terminals.questions.length;
  $("tabTerm").textContent = `Terminal ${S.terminals.sessions.length}${asking ? ` · รอคุณ ${asking}` : ""}`;
  const teamAsking = Object.values(S.running).reduce((n, r) => n + r.questions.length, 0);
  $("tabTasks").textContent = `บอร์ด${teamAsking ? ` · รอคุณ ${teamAsking}` : ""}`;
  $("tabTasks").ariaPressed = String(view === "tasks");
  $("tabTerm").ariaPressed = String(view === "terminals");
  $("tasks").hidden = view !== "tasks";
  $("terminals").hidden = view !== "terminals";
  view === "tasks" ? renderTasks() : renderTerminals();
}

let pending = null;
function schedule() { pending ??= setTimeout(() => { pending = null; render(); }, 100); }

async function refresh() {
  const r = await fetch("/api/state").catch(() => null);
  if (!r) return fail(OFFLINE);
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
  if (id !== selected) {
    tab = "summary";
    agent = null;
    agentPicked = false;
    lastLog = null;
    folds.clear();
    logBoxes.clear();
    for (const pane of ["paneSummary", "paneSteps"]) {
      const el = $(pane), hidden = el.hidden;
      el.hidden = false;
      el.scrollTop = 0;
      el.hidden = hidden;
    }
  }
  selected = id; logs = [];
  headKey = summaryKey = stepsKey = permitsKey = membersKey = "";
  if (intent && intent.id !== id) intent = null;
  replies.clear();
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
  // แผงที่ถูกซ่อนไปเสียตำแหน่ง scroll กลับมาให้เริ่มที่ล่างสุด
  lastLog = null;
  history.replaceState(null, "", next === "terminals" ? "#terminal" : selected ? `#${selected}` : "/");
  render();
}

$("tabTasks").onclick = () => show("tasks");
$("tabTerm").onclick = () => show("terminals");
$("closePanel").onclick = () => open(null);
for (const [button, , name] of PANES) $(button).onclick = () => { tab = name; render(); };
/* ---------- ปุ่มลัดแบบ Linear ---------- */

/** รายการให้เลือกด้วยเลขหรือคลิก ใช้ทั้งเปลี่ยนสถานะ ความสำคัญ และดูปุ่มลัด */
function keyMenu(title, rows) {
  $("pickTitle").textContent = title;
  $("pickList").replaceChildren(...rows.map(([key, label, run]) => h("button", { type: "button", className: "pick", onclick: () => { $("pickDialog").close(); run?.(); } },
    h("kbd", {}, key), label)));
  $("pickDialog").showModal();
}
$("pickDialog").onkeydown = (e) => {
  const hit = [...$("pickList").children].find((b) => b.firstChild.textContent === e.key);
  if (hit) { e.preventDefault(); e.stopPropagation(); hit.click(); }
};
const showKeys = () => keyMenu("ปุ่มลัด", [["C", "งานใหม่"], ["/", "ค้นหาการ์ด"], ["J K", "การ์ดถัดไป / ก่อนหน้า (หรือลูกศรขึ้นลง)"], ["H L", "คอลัมน์ซ้าย / ขวา"],
  ["Enter", "เปิดการ์ด"], ["S", "เปลี่ยนสถานะการ์ดที่เลือก"], ["P", "เปลี่ยนความสำคัญ"], ["Esc", "ปิดแผง หรือล้างคำค้น"]]);
$("keys").onclick = showKeys;
$("search").oninput = () => schedule();
$("search").onkeydown = (e) => {
  if (e.key === "Escape") { e.preventDefault(); $("search").value = ""; $("search").blur(); schedule(); }
  if (e.key === "Enter") { e.preventDefault(); document.querySelector("#board .cards .card")?.focus(); }
};

/** ย้าย focus ไปการ์ดข้างเคียง ข้ามคอลัมน์ที่ไม่มีการ์ด */
function step(down, right) {
  const lists = columns.map((c) => [...c.cards.querySelectorAll(".card")]);
  const col = lists.findIndex((l) => l.includes(document.activeElement));
  if (col < 0) return lists.find((l) => l.length)?.[0]?.focus();
  const row = lists[col].indexOf(document.activeElement);
  if (down) return lists[col][Math.min(Math.max(row + down, 0), lists[col].length - 1)].focus();
  for (let i = col + right; i >= 0 && i < lists.length; i += right)
    if (lists[i].length) return lists[i][Math.min(row, lists[i].length - 1)].focus();
}

const MOVES = { KeyJ: [1, 0], ArrowDown: [1, 0], KeyK: [-1, 0], ArrowUp: [-1, 0], KeyH: [0, -1], ArrowLeft: [0, -1], KeyL: [0, 1], ArrowRight: [0, 1] };
document.addEventListener("keydown", (e) => {
  const typing = e.target.closest("input,textarea,select,dialog");
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.code === "KeyC") { e.preventDefault(); $("addTask").click(); }
  if (e.key === "Escape" && selected) open(null);
  if (view !== "tasks") return;
  // ใช้ e.code ปุ่มลัดจึงทำงานแม้แป้นพิมพ์เป็นภาษาไทย
  if (e.code === "Slash") { e.preventDefault(); return e.shiftKey ? showKeys() : $("search").focus(); }
  if (MOVES[e.code]) { e.preventDefault(); return step(...MOVES[e.code]); }
  const t = S.tasks.find((x) => x.id === (e.target.closest(".card")?.dataset.id ?? selected));
  if (!t) return;
  if (e.code === "KeyS") {
    e.preventDefault();
    keyMenu(`ย้าย ${t.key} ไป`, COLUMNS.map((c, i) => [String(i + 1), c.name, () => moveCard(t.id, c.drop)]));
  }
  if (e.code === "KeyP") {
    e.preventDefault();
    keyMenu(`ความสำคัญของ ${t.key}`, Object.entries(PRIORITY).map(([v, name]) => [v, name, () => post("/api/tasks/update", { taskId: t.id, priority: Number(v) })]));
  }
});
$("say").onsubmit = async (e) => {
  e.preventDefault();
  const task = current();
  const more = intent?.id === selected ? { startNow: intent.startNow, reopen: intent.reopen } : {};
  if (await post("/api/say", { taskId: selected, member: task?.session ? "" : $("to").value, text: $("msg").value, attachments: replies.ids(), ...more })) {
    $("msg").value = "";
    replies.clear();
    intent = null;
    render();
  }
};

/* ---------- ไฟล์แนบ ---------- */

const uploadUrl = (projectId, id) => `/api/upload?projectId=${encodeURIComponent(projectId)}&id=${encodeURIComponent(id)}`;
function chip(projectId, id, name, remove) {
  return h("span", { className: "chip", title: name },
    /\.(png|jpe?g|gif|webp)$/i.test(id) ? h("img", { src: uploadUrl(projectId, id), alt: "" }) : null,
    h("span", {}, name),
    remove ? h("button", { type: "button", ariaLabel: `เอา ${name} ออก`, onclick: remove }, "×") : null);
}
/** รายการไฟล์ที่อัปโหลดแล้วของช่องหนึ่งช่อง owner บอกโปรเจกต์ที่จะเก็บ */
function attacher(list, owner) {
  let items = [], projectId = null;
  const draw = () => $(list).replaceChildren(...items.map((f) => chip(projectId, f.id, f.name, () => { items = items.filter((x) => x !== f); draw(); })));
  const self = {
    ids: () => items.map((f) => f.id),
    clear() { items = []; draw(); },
    /** ไฟล์อยู่ในโปรเจกต์ใดโปรเจกต์หนึ่ง เปลี่ยนโปรเจกต์แล้วต้องแนบใหม่ */
    keep(id) { if (items.length && id !== projectId) self.clear(); },
    async add(files) {
      const id = owner();
      if (!id) return fail("เลือกโปรเจกต์ก่อน");
      self.keep(id);
      projectId = id;
      for (const file of files) {
        if (items.length >= 10) return fail("แนบได้ไม่เกิน 10 ไฟล์");
        const r = await fetch(`/api/upload?projectId=${encodeURIComponent(id)}&name=${encodeURIComponent(file.name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) return fail(data.error || "อัปโหลดไม่สำเร็จ");
        items.push(data);
        draw();
      }
      fail("");
    },
  };
  return self;
}
const fresh = attacher("cchips", () => target());
const replies = attacher("mchips", () => current()?.projectId);
const inDialog = attacher("dchips", () => $("taskProject").value);

let picking = null;
for (const [button, box] of [["cattach", fresh], ["mattach", replies], ["dattach", inDialog]]) $(button).onclick = () => { picking = box; $("picker").click(); };
$("picker").onchange = () => { picking?.add([...$("picker").files]); $("picker").value = ""; };
/** วางรูปจาก clipboard หรือลากไฟล์มาใส่ */
function accepts(el, box) {
  el.addEventListener("paste", (e) => { if (e.clipboardData.files.length) { e.preventDefault(); box.add([...e.clipboardData.files]); } });
  el.addEventListener("dragover", (e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); el.classList.add("over"); } });
  el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("over"); });
  el.addEventListener("drop", (e) => {
    el.classList.remove("over");
    if (e.dataTransfer.files.length) { e.preventDefault(); box.add([...e.dataTransfer.files]); }
  });
}
accepts($("composer"), fresh);
accepts($("say"), replies);
accepts($("taskDialog"), inDialog);

/* ---------- ช่องสั่งงาน ---------- */

/** โปรเจกต์ที่การ์ดใหม่จะเข้า */
const target = () => follows?.projectId || project || $("cproject").value || S.projects[0]?.id;

/** ตัวเลือกว่าให้ใครทำ ของโปรเจกต์หนึ่ง */
function workers(projectId) {
  const clis = S.terminals.sessions.filter((s) => s.projectId === projectId && s.kind !== "background");
  return [["", "อัตโนมัติ (claude ที่ว่าง ไม่มีใช้ทีมเบื้องหลัง)"], ["bg", "ทีมเบื้องหลัง"],
    ...clis.map((s) => [`s:${s.sessionId}`, `claude ใน terminal: ${sessionName(s)} (${!s.linked && !s.working ? "ยังไม่เชื่อม" : s.working ? "กำลังทำ จะส่งเมื่อว่าง" : "ว่าง"})`]),
    ...S.teams.map((t) => [t.id, `ทีมที่บันทึกไว้: ${t.name}`])];
}
function fillWorkers(select, projectId, value) {
  options(workers(projectId), value)(select);
  for (const o of select.options) o.disabled = o.textContent.endsWith("(ยังไม่เชื่อม)");
}

let composerKey = "";
function renderComposer() {
  $("composer").hidden = !S.projects.length;
  const select = $("cproject");
  select.hidden = !!project || !!follows;
  const key = JSON.stringify([project, follows, S.projects.map((p) => p.id), workers(target())]);
  if (key !== composerKey) {
    composerKey = key;
    options(S.projects.map((p) => [p.id, p.name]), project || select.value)(select);
    fillWorkers($("cwho"), target(), $("cwho").value);
  }
  fresh.keep(target());
  $("follow").hidden = !follows;
  $("follow").replaceChildren(...(follows ? [`ต่อจาก ${follows.key} `, h("button", { type: "button", ariaLabel: "ยกเลิกการต่อจากงานเดิม", onclick: () => { follows = null; render(); } }, "×")] : []));
  const team = ["", "bg"].includes($("cwho").value);
  $("cmode").disabled = $("cmodel").disabled = !team;
}
$("cproject").onchange = () => { composerKey = ""; renderComposer(); };
$("cwho").onchange = renderComposer;

async function create(backlog) {
  const text = $("ctext").value.trim();
  if (!text) return fail("พิมพ์งานก่อน");
  const [first, ...rest] = text.split("\n");
  const long = first.length > 120;
  const who = $("cwho").value;
  const r = await send("/api/tasks", {
    projectId: target(), title: long ? `${first.slice(0, 80)}…` : first, body: long ? text : rest.join("\n").trim(), backlog,
    ...(who.startsWith("s:") ? { sessionId: who.slice(2) } : who && who !== "bg" ? { teamId: who } : { mode: $("cmode").value, model: $("cmodel").value, background: who === "bg" }),
    attachments: fresh.ids(), followsId: follows?.id,
  });
  fail(r.error);
  if (!r.ok) return;
  $("ctext").value = "";
  $("cmode").value = "do";
  fresh.clear();
  follows = null;
  render();
}
$("composer").onsubmit = (e) => { e.preventDefault(); create(false); };
$("cbacklog").onclick = () => create(true);

/* เมนู @ ไฟล์ และ / skill */
let choices = [], at = 0, token = null, asked = 0;
const skillCache = new Map();

function closeMenu() { choices = []; token = null; asked++; $("menu").hidden = true; }
function drawMenu() {
  $("menu").hidden = !choices.length;
  $("menu").replaceChildren(...choices.map((c, i) => {
    const b = h("button", { type: "button", role: "option", ariaSelected: String(i === at), onmousedown: (e) => { e.preventDefault(); pick(i); } },
      c.label, h("span", { className: "m" }, c.note ?? ""));
    return b;
  }));
  $("menu").children[at]?.scrollIntoView({ block: "nearest" });
}
function pick(i) {
  const c = choices[i];
  const box = $("ctext");
  box.setRangeText(`${c.label} `, token.start, box.selectionStart, "end");
  closeMenu();
  box.focus();
}
async function suggest() {
  const box = $("ctext");
  const found = box.value.slice(0, box.selectionStart).match(/(?:^|\s)(@[^\s]*|\/[\w:.-]*)$/)?.[1];
  if (!found) return closeMenu();
  const projectId = target();
  const seq = ++asked;
  const query = found.slice(1);
  let list;
  if (found[0] === "@") {
    const files = await (await fetch(`/api/files?projectId=${encodeURIComponent(projectId)}&q=${encodeURIComponent(query)}`)).json();
    list = files.map((f) => ({ label: `@${f}` }));
  } else {
    if (!skillCache.has(projectId)) skillCache.set(projectId, fetch(`/api/skills?projectId=${encodeURIComponent(projectId)}`).then((r) => r.json()));
    list = (await skillCache.get(projectId)).filter((s) => s.name.toLowerCase().includes(query.toLowerCase())).slice(0, 30).map((s) => ({ label: `/${s.name}`, note: s.description }));
  }
  // คำตอบของการพิมพ์ครั้งเก่า
  if (seq !== asked) return;
  choices = list;
  at = 0;
  token = { start: box.selectionStart - found.length };
  drawMenu();
}
$("ctext").oninput = suggest;
$("ctext").onblur = closeMenu;
$("ctext").onkeydown = (e) => {
  if (e.isComposing) return;
  if (choices.length) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); at = (at + (e.key === "ArrowDown" ? 1 : choices.length - 1)) % choices.length; return drawMenu(); }
    if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return pick(at); }
    if (e.key === "Escape") { e.preventDefault(); return closeMenu(); }
  }
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); create(false); }
};

/* ---------- กล่องงานใหม่และโปรเจกต์ ---------- */

function fillForProject(projectId) {
  const git = S.projects.find((p) => p.id === projectId)?.git !== false;
  $("placeTree").disabled = !git;
  if (!git) $("placeFolder").checked = true;
  const open = S.tasks.filter((t) => t.projectId === projectId && t.status !== "closed");
  options([["", "ไม่ต้องรอ"], ...open.map((t) => [t.id, `${t.key} ${t.title}`])], "")($("taskBlocker"));

  fillWorkers($("taskTeam"), projectId, "");
  pickWorker();
}

/** ตัวเลือกของทีมเบื้องหลังไม่มีผลกับงานที่ส่งเข้า terminal เอง */
function pickWorker() {
  $("teamOnly").hidden = $("taskTeam").value.startsWith("s:");
}
$("taskProject").onchange = () => { inDialog.keep($("taskProject").value); fillForProject($("taskProject").value); };
$("taskTeam").onchange = pickWorker;
$("addTask").onclick = () => {
  if (!S.projects.length) return fail("เพิ่มโปรเจกต์ก่อน");
  options(S.projects.map((p) => [p.id, p.name]), project || $("taskProject").value)($("taskProject"));
  // เลือกจาก sidebar แล้ว ไม่ต้องถามซ้ำ
  $("taskProjectRow").hidden = !!project;
  fillForProject($("taskProject").value);
  $("taskTeam").value = "";
  $("taskDialog").returnValue = "";
  inDialog.clear();
  $("taskDialog").showModal();
};
$("taskDialog").onclose = async () => {
  const choice = $("taskDialog").returnValue;
  if (choice !== "ok" && choice !== "backlog") return;
  const who = $("taskTeam").value;
  const r = await send("/api/tasks", {
    projectId: $("taskProject").value, ...(who.startsWith("s:") ? { sessionId: who.slice(2) } : who === "bg" ? { background: true } : { teamId: who }), title: $("taskTitle").value, body: $("taskBody").value,
    priority: $("taskPriority").value, blockedBy: $("taskBlocker").value ? [$("taskBlocker").value] : [], backlog: choice === "backlog",
    interview: $("taskInterview").checked, place: $("placeFolder").checked ? "folder" : "worktree", attachments: inDialog.ids(),
  });
  fail(r.error);
  if (!r.ok) return;
  $("taskTitle").value = $("taskBody").value = "";
  $("taskPriority").value = "3";
  inDialog.clear();
  view = "tasks";
  // ให้เห็นการ์ดใหม่บนบอร์ดแม้กำลังกรองโปรเจกต์อื่น
  if (project && project !== r.data.projectId) choose(r.data.projectId);
  render();
};
$("addProject").onclick = () => { $("projectDialog").returnValue = ""; $("projectDialog").showModal(); };
$("projectDialog").onclose = async () => {
  if ($("projectDialog").returnValue === "ok" && (await post("/api/projects", { path: $("folder").value }))) $("folder").value = "";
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

// เวลาที่ใช้และคำสั่งที่รันอยู่เปลี่ยนโดยไม่มี event สถานะ
setInterval(() => { if (Object.keys(S.running).length && !document.hidden) refresh(); }, 3000);
const stream = new EventSource("/api/stream");
stream.addEventListener("event", (e) => {
  const entry = JSON.parse(e.data);
  if (entry.taskId === selected) logs.push(entry);
  if (entry.kind === "state") refresh(); else schedule();
});
stream.addEventListener("state", refresh);
stream.addEventListener("question", refresh);
stream.onopen = () => { if ($("error").textContent === OFFLINE) fail(""); refresh(); };
// EventSource ต่อใหม่เอง แค่บอกให้รู้ว่าตอนนี้กดอะไรไปก็ไม่ถึง
stream.onerror = () => fail(OFFLINE);

refresh().then(() => {
  const hash = location.hash.slice(1);
  if (hash === "terminal") show("terminals");
  else if (hash) open(hash);
});
