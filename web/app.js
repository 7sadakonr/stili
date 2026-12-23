const $ = (id) => document.getElementById(id);
const ROLES = { orchestrator: "Orchestrator", worker: "Worker", advisor: "Advisor" };
const STATE_TH = { busy: "กำลังทำ", idle: "ว่าง", waiting: "รอคุณตอบ" };
const COLUMNS = [["รอคิว", ["queued"]], ["กำลังทำ", ["running"]], ["draft PR รอรีวิว", ["pr"]], ["ต้องให้คนดู", ["escalated", "stopped"]]];
let S = { projects: [], tasks: [], config: {}, running: null };
let selected = null;
let logs = [];
let askKey = "";

// สร้าง element ด้วย textContent เท่านั้น ข้อความจาก agent และ issue ไม่ถูกตีความเป็น HTML
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false));
  return el;
}

function fail(message) { $("error").textContent = message; $("error").hidden = !message; }
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  fail(r.ok ? "" : data.error || `คำสั่งไม่สำเร็จ (${r.status})`);
  await refresh();
  return r.ok;
}

const visible = () => S.tasks.filter((t) => !$("project").value || t.projectId === $("project").value);
const questionsFor = (t) => (S.running?.taskId === t.id ? S.running.questions : []);

function card(t) {
  const project = S.projects.find((p) => p.id === t.projectId)?.name;
  const from = t.issue ? `#${t.issue} GitHub` : t.source === "cli" ? "/stili:bug" : "จากเว็บ";
  const waiting = questionsFor(t).length;
  return h("button", { className: `task${t.id === selected ? " sel" : ""}`, onclick: () => open(t.id) },
    t.title,
    h("span", { className: "m" }, [project, from, t.status === "running" && `รอบ ${t.round}/${S.config.maxRounds}`].filter(Boolean).join(" · ")),
    waiting ? h("span", { className: "m warn" }, `รอคุณตอบ ${waiting} ข้อ`) : null,
    t.prUrl ? h("span", { className: "m ok" }, t.prUrl.replace(/^.*\/pull\//, "draft PR #")) : null,
    t.reason ? h("span", { className: "m bad" }, t.reason.slice(0, 140)) : null);
}

function renderBoard() {
  $("board").replaceChildren(...COLUMNS.map(([title, statuses]) => {
    const list = visible().filter((t) => statuses.includes(t.status));
    if (statuses.includes("pr") || statuses.includes("escalated")) list.reverse();
    return h("section", {}, h("h2", {}, `${title} (${list.length})`), list.map(card));
  }));
}

function renderRoom() {
  const t = S.tasks.find((x) => x.id === selected);
  if (!t) return;
  const live = S.running?.taskId === t.id;
  $("queue").replaceChildren(...visible().slice().reverse().map(card));
  const safeUrl = t.prUrl?.startsWith("https://") ? t.prUrl : null;
  $("head").replaceChildren(
    h("h2", {}, t.title),
    h("span", { className: "m" }, t.branch ?? ""),
    safeUrl ? h("a", { href: safeUrl, target: "_blank", rel: "noopener noreferrer" }, "เปิด draft PR") : "",
    t.reason ? h("p", { className: "bad" }, t.reason) : "",
    t.body ? h("details", {}, h("summary", {}, "รายละเอียด bug"), h("pre", {}, t.body)) : "",
    h("div", { className: "row" },
      t.status === "running" || t.status === "queued"
        ? h("button", { onclick: () => post("/api/stop", { taskId: t.id }) }, "หยุดงาน")
        : h("button", { onclick: () => post("/api/requeue", { taskId: t.id }) }, "เข้าคิวใหม่")));
  $("say").hidden = !live;
  renderAgents(live);
  renderQuestions(questionsFor(t));
  const s = t.summary;
  $("summary").replaceChildren(s
    ? h("dl", {}, [["ตอนนี้ทำอะไร", s.doing], ["ผลลัพธ์", s.result], ["ลองแล้วไม่เวิร์ค", s.failed]].flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]))
    : h("p", { className: "m" }, "ยังไม่มีสรุป (อัปเดตทุก 30 วินาที)"));
}

function renderAgents(live) {
  const scroll = Object.fromEntries([...document.querySelectorAll(".log")].map((el) =>
    [el.dataset.role, el.scrollTop + el.clientHeight >= el.scrollHeight - 8 ? null : el.scrollTop]));
  $("agents").replaceChildren(...Object.entries(ROLES).map(([role, name]) => {
    const state = live ? S.running.agents[role] : "idle";
    const lines = logs.filter((e) => e.role === role && e.kind !== "state").slice(-80);
    const log = h("div", { className: "log" }, lines.length
      ? lines.map((e) => h("pre", { className: e.kind }, e.kind === "user" ? `คุณ: ${e.text}` : e.text))
      : h("span", { className: "m" }, "ยังไม่มีความเคลื่อนไหว"));
    log.dataset.role = role;
    return h("div", { className: "agent" },
      h("div", { className: "bar" }, h("b", {}, name),
        h("span", { className: `m${state === "busy" ? " ok" : state === "waiting" ? " warn" : ""}` }, `${S.config.models?.[role] ?? ""} · ${STATE_TH[state]}`),
        h("span", { className: "sp" }),
        live ? h("button", { onclick: () => { $("to").value = role; $("msg").focus(); } }, "คุย") : null,
        live && state !== "idle" ? h("button", { onclick: () => post("/api/interrupt", { taskId: selected, role }) }, "หยุด") : null),
      log);
  }));
  for (const el of document.querySelectorAll(".log")) el.scrollTop = scroll[el.dataset.role] ?? el.scrollHeight;
}

function renderQuestions(list) {
  const key = list.map((q) => q.id).join();
  if (key === askKey) return; // ไม่วาดใหม่ ข้อความที่กำลังพิมพ์จะได้ไม่หาย
  askKey = key;
  $("questions").replaceChildren(...list.map((q) => (q.tool === "AskUserQuestion" ? choiceBox(q) : permissionBox(q))));
}

function permissionBox(q) {
  const why = h("input", { placeholder: "เหตุผลถ้าไม่อนุมัติ (ไม่บังคับ)" });
  return h("div", { className: "ask" },
    h("b", { className: "warn" }, `${ROLES[q.role]} ขอใช้ ${q.tool}`),
    h("pre", {}, q.input.command ?? q.input.file_path ?? JSON.stringify(q.input, null, 2)),
    why,
    h("div", { className: "row" },
      h("button", { className: "pri", onclick: () => post("/api/answer", { id: q.id, allow: true }) }, "อนุมัติ"),
      h("button", { onclick: () => post("/api/answer", { id: q.id, allow: false, message: why.value }) }, "ไม่อนุมัติ")));
}

function choiceBox(q) {
  const picked = (q.input.questions ?? []).map(() => new Set());
  const own = [];
  const blocks = (q.input.questions ?? []).map((item, i) => {
    own[i] = h("input", { placeholder: "ตอบเอง…" });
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
    h("b", { className: "warn" }, `${ROLES[q.role]} ถามคุณ`),
    blocks,
    h("div", { className: "row" }, h("button", { className: "pri", onclick: () => {
      const answers = {};
      for (const [i, item] of q.input.questions.entries()) {
        const value = own[i].value.trim() || [...picked[i]].join(", ");
        if (!value) return fail("ยังตอบไม่ครบ");
        answers[item.question] = value;
      }
      post("/api/answer", { id: q.id, allow: true, answers });
    } }, "ส่งคำตอบ")));
}

function render() {
  const keep = $("project").value;
  const options = () => S.projects.map((p) => h("option", { value: p.id }, p.name));
  $("project").replaceChildren(h("option", { value: "" }, "ทุกโปรเจกต์"), ...options());
  $("project").value = keep;
  if (!$("bugDialog").open) $("bugProject").replaceChildren(...options());
  const queued = S.tasks.filter((t) => t.status === "queued").length;
  $("status").textContent = `loop: ${S.config.loop ? (S.running ? "กำลังรัน" : "เปิด") : "หยุด"} · ในคิว ${queued} งาน`;
  $("loop").textContent = S.config.loop ? "หยุด loop" : "เริ่ม loop";
  $("board").hidden = !!selected;
  $("room").hidden = !selected;
  $("back").hidden = !selected;
  selected ? renderRoom() : renderBoard();
}

let pending = null;
function schedule() { pending ??= setTimeout(() => { pending = null; render(); }, 100); }

async function refresh() {
  const r = await fetch("/api/state");
  if (!r.ok) return fail("สิทธิ์เข้าใช้หมดอายุ เปิดใหม่ด้วย /stili:web");
  S = await r.json();
  const waiting = S.running?.questions.length ?? 0;
  document.title = waiting ? `(${waiting}) รอคุณตอบ · stili` : "stili";
  schedule();
}

async function open(id) {
  selected = id; askKey = ""; logs = [];
  $("questions").replaceChildren();
  history.replaceState(null, "", id ? `#${id}` : "/");
  if (id) logs = await (await fetch(`/api/log?task=${encodeURIComponent(id)}`)).json();
  render();
}

$("back").onclick = () => open(null);
$("project").onchange = render;
$("loop").onclick = () => post("/api/loop", { on: !S.config.loop });
$("addBug").onclick = () => {
  if (!S.projects.length) return fail("เพิ่มโปรเจกต์ก่อน");
  $("bugProject").value = $("project").value || S.projects[0].id;
  $("bugDialog").showModal();
};
$("addProject").onclick = () => $("projectDialog").showModal();
$("bugDialog").onclose = async () => {
  const d = $("bugDialog");
  if (d.returnValue !== "ok") return;
  d.returnValue = "";
  if (await post("/api/tasks", { projectId: $("bugProject").value, title: $("bugTitle").value, body: $("bugBody").value }))
    $("bugTitle").value = $("bugBody").value = "";
};
$("projectDialog").onclose = () => {
  const d = $("projectDialog");
  if (d.returnValue !== "ok") return;
  d.returnValue = "";
  post("/api/projects", { path: $("path").value });
};
$("say").onsubmit = async (e) => {
  e.preventDefault();
  if (await post("/api/say", { taskId: selected, role: $("to").value, text: $("msg").value })) $("msg").value = "";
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

refresh().then(() => location.hash && open(location.hash.slice(1)));
