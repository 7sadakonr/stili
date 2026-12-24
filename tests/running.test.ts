import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const web = (name: string) => readFileSync(join(import.meta.dir, "..", "web", name), "utf8");

/* ---------- DOM จำลอง เท่าที่ web/app.js ใช้ ---------- */

const camel = (name: string) => name.replace(/-(\w)/g, (_, c: string) => c.toUpperCase());

class El {
  [key: string]: any;
  tagName: string;
  id = "";
  className = "";
  value = "";
  hidden = false;
  disabled = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  childNodes: (El | string)[] = [];
  parentNode: El | null = null;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  /** ค่า --beat ล่าสุด และเวลา (จำลอง) ที่ถูกตั้ง */
  beat?: { value: string; at: number };
  style: any;

  constructor(tag: string, private doc: Doc) {
    this.tagName = tag.toUpperCase();
    const props: Record<string, string> = {};
    this.style = {
      setProperty: (name: string, value: string) => {
        props[name] = String(value);
        if (name === "--beat") this.beat = { value: String(value), at: doc.clock.now };
      },
      getPropertyValue: (name: string) => props[name] ?? "",
      removeProperty: (name: string) => void delete props[name],
    };
  }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    const set = (names: string[]) => (this.className = names.join(" "));
    const has = (name: string) => list().includes(name);
    const toggle = (name: string, force = !has(name)) => (set(force ? [...new Set([...list(), name])] : list().filter((x) => x !== name)), force);
    return { contains: has, toggle, add: (...names: string[]) => names.forEach((n) => toggle(n, true)), remove: (...names: string[]) => names.forEach((n) => toggle(n, false)) };
  }
  get children() { return this.childNodes.filter((c): c is El => c instanceof El); }
  get options() { return this.children; }
  get firstChild() { return this.childNodes[0] ?? null; }
  get parentElement() { return this.parentNode; }
  get textContent(): string { return this.childNodes.map((c) => (c instanceof El ? c.textContent : c)).join(""); }
  set textContent(text: string) { this.replaceChildren(String(text)); }
  private adopt(nodes: any[]): (El | string)[] {
    return nodes.map((n) => {
      if (!(n instanceof El)) return String(n);
      n.remove();
      n.parentNode = this;
      return n;
    });
  }
  append(...nodes: any[]) { this.childNodes.push(...this.adopt(nodes)); }
  appendChild(node: El) { this.append(node); return node; }
  prepend(...nodes: any[]) { this.childNodes.unshift(...this.adopt(nodes)); }
  insertBefore(node: El, before: El | null) {
    const [n] = this.adopt([node]);
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at < 0 ? this.childNodes.length : at, 0, n!);
    return node;
  }
  replaceChildren(...nodes: any[]) {
    for (const c of this.children) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parentNode) this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = String(value);
    if (name === "class") this.className = String(value);
    else if (name === "id") this.id = String(value);
    else if (name.startsWith("data-")) this.dataset[camel(name.slice(5))] = String(value);
  }
  getAttribute(name: string): string | null {
    if (name === "class") return this.className;
    if (name === "id") return this.id;
    if (name.startsWith("data-")) return this.dataset[camel(name.slice(5))] ?? null;
    return this.attrs[name] ?? null;
  }
  contains(other: any): boolean { return other === this || this.children.some((c) => c.contains(other)); }
  all(): El[] { return this.children.flatMap((c) => [c, ...c.all()]); }
  matches(selector: string) { return matches(this, selector); }
  closest(selector: string): El | null { return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null; }
  querySelectorAll(selector: string) { return this.all().filter((e) => e.matches(selector)); }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(type: string, f: (e: any) => void) { (this.listeners ??= {})[type] = f; }
  setSelectionRange() {}
  scrollIntoView() {}
  focus() { this.doc.activeElement = this; }
  blur() { this.doc.activeElement = null; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

/** selector แบบ tag #id .class [attr="v"] :not(...) คั่นด้วยช่องว่างหรือ > */
function compound(el: El, part: string): boolean {
  const token = /(::?[\w-]+(?:\([^)]*\))?)|\[([\w-]+)(?:="?([^"\]]*)"?)?\]|([#.]?)([\w-]+|\*)/gy;
  let end = 0;
  let ok = true;
  for (const m of part.matchAll(token)) {
    end = m.index + m[0].length;
    const [, pseudo, attr, value, mark, name] = m;
    if (pseudo) {
      const not = pseudo.match(/^:not\((.*)\)$/);
      if (not) ok &&= !matches(el, not[1]!);
      else if (!/^::?(before|after)$/.test(pseudo)) throw new Error(`DOM จำลองไม่รองรับ ${pseudo}`);
    } else if (attr) ok &&= value === undefined ? el.getAttribute(attr) !== null : el.getAttribute(attr) === value;
    else if (mark === "#") ok &&= el.id === name;
    else if (mark === ".") ok &&= el.classList.contains(name!);
    else ok &&= name === "*" || el.tagName === name!.toUpperCase();
  }
  if (end !== part.length) throw new Error(`DOM จำลองอ่าน selector ไม่ได้: ${part}`);
  return ok;
}

function matches(el: El, selector: string): boolean {
  return selector.split(",").some((one) => {
    const parts = one.trim().replace(/\s*>\s*/g, " >").split(/\s+/);
    const up = (node: El, i: number): boolean => {
      if (!compound(node, parts[i]!.replace(/^>/, ""))) return false;
      if (i === 0) return true;
      if (parts[i]!.startsWith(">")) return !!node.parentNode && up(node.parentNode, i - 1);
      for (let p = node.parentNode; p; p = p.parentNode) if (up(p, i - 1)) return true;
      return false;
    };
    return up(el, parts.length - 1);
  });
}

class Doc {
  body: El;
  title = "";
  activeElement: El | null = null;
  constructor(public clock: { now: number }) {
    this.body = new El("body", this);
    // โครงจาก index.html จริง selector ของ CSS จึงเห็นบรรพบุรุษตรงกับหน้าเว็บ
    const stack = [this.body];
    const html = web("index.html").split(/<body[^>]*>/)[1]!.split("</body>")[0]!;
    for (const [, closing, tag, rest] of html.matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|[^>"])*)>/g)) {
      if (closing) { stack.pop(); continue; }
      const el = new El(tag!, this);
      for (const [, name, value] of rest!.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        el.setAttribute(name!, value ?? "");
        if (name === "hidden") el.hidden = true;
      }
      stack.at(-1)!.append(el);
      if (!/^(input|br|hr|img|meta|link)$/i.test(tag!)) stack.push(el);
    }
  }
  createElement(tag: string) { return new El(tag, this); }
  getElementById(id: string) { return this.body.all().find((e) => e.id === id) ?? null; }
  querySelectorAll(selector: string) { return this.body.querySelectorAll(selector); }
  querySelector(selector: string) { return this.body.querySelector(selector); }
  addEventListener() {}
}

/* ---------- ตัวรัน web/app.js ---------- */

const START = 1_800_000_000_123;
const settle = () => new Promise<void>((done) => setImmediate(done));

async function boot(initial: any, { now = START } = {}) {
  const clock = { now };
  const document = new Doc(clock);
  let state = initial;
  let timers: (() => void)[] = [];
  const streams: Record<string, (e: any) => void> = {};

  class FakeDate extends Date {
    constructor(...args: any[]) { super(...((args.length ? args : [clock.now]) as [number])); }
    static override now() { return clock.now; }
  }
  const later = (f: () => void) => timers.push(f);
  const env: Record<string, unknown> = {
    document,
    localStorage: { getItem: () => "", setItem() {} },
    location: { hash: "" },
    history: { replaceState() {} },
    fetch: async (url: string) => {
      const body = url === "/api/state" ? structuredClone(state) : [];
      return { ok: true, status: 200, json: async () => body };
    },
    EventSource: class { addEventListener(type: string, f: (e: any) => void) { streams[type] = f; } },
    setTimeout: later,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    requestAnimationFrame: later,
    Date: FakeDate,
    performance: { now: () => clock.now - START },
  };
  env.window = env;
  new Function(...Object.keys(env), web("app.js"))(...Object.values(env));

  const flush = async () => {
    for (let i = 0; i < 4; i++) {
      await settle();
      for (const f of timers.splice(0)) f();
    }
  };
  await flush();

  const $ = (selector: string) => document.querySelectorAll(selector);
  const card = (id: string) => {
    const found = $("#board .card").find((e) => e.dataset.id === id);
    if (!found) throw new Error(`ไม่พบการ์ด ${id}`);
    return found;
  };
  return {
    clock,
    document,
    $,
    card,
    dot: (projectId: string) => $("#projects .item").find((e) => e.dataset.id === projectId)!.querySelector(".dot")!,
    async redraw(next: any = state) {
      state = next;
      streams.state!({});
      await flush();
    },
    async open(id: string) {
      card(id).onclick();
      await flush();
    },
  };
}

/* ---------- state ---------- */

const project = (id: string, extra: object = {}) => ({ id, name: id, path: `/tmp/${id}`, git: true, busy: false, sessions: 0, ...extra });
const team = { id: "team", name: "team", maxRounds: 3, members: [{ id: "lead", name: "Lead", model: "opus", lead: true }, { id: "dev", name: "Dev", model: "sonnet" }] };
const task = (id: string, status: string, extra: object = {}) => ({ id, key: id.toUpperCase(), projectId: "p", title: id, status, createdAt: 1, priority: 3, team, round: 1, ...extra });
const session = (sessionId: string, extra: object = {}) => ({
  sessionId, projectId: "p", cwd: `/tmp/${sessionId}`, kind: "interactive", status: "idle", working: false,
  linked: true, hooked: true, accepts: true, worker: false, agents: [], messages: [], ...extra,
});
const question = (id: string, extra: object = {}) => ({ id, tool: "Bash", input: { command: "ls" }, ...extra });
const running = (agents: object = {}, questions: object[] = []) => ({ agents, questions });
const state = ({ projects = [project("p")], tasks = [] as object[], runs = {}, sessions = [] as object[], questions = [] as object[] } = {}) =>
  ({ settings: { teamSize: 3, permissionModel: "haiku" }, projects, teams: [], roles: [], tasks, running: runs, terminals: { sessions, questions } });

/** การ์ดหนึ่งใบต้องมีสัญญาณครบสามอย่าง หรือไม่มีเลย */
const signal = (el: El) => ({
  run: el.classList.contains("run"),
  now: el.querySelectorAll(".now").some((e) => e.textContent.includes("กำลังทำ")),
  pulse: el.querySelectorAll("i.pulse").length > 0,
});
const ON = { run: true, now: true, pulse: true };
const OFF = { run: false, now: false, pulse: false };
const quiet = (el: El) => ({ run: el.classList.contains("run"), now: el.querySelectorAll(".now").length, pulse: el.querySelectorAll(".pulse").length });
const NONE = { run: false, now: 0, pulse: 0 };

/* ---------- การ์ด ---------- */

test("running team card shows the working signal", async () => {
  const page = await boot(state({ tasks: [task("t", "running")], runs: { t: running({ lead: "busy" }) } }));
  expect(signal(page.card("t"))).toEqual(ON);
});

test("running terminal card with a live session shows the working signal", async () => {
  const page = await boot(state({ tasks: [task("t", "running", { session: "s" })], sessions: [session("s", { working: true, status: "busy" })] }));
  expect(signal(page.card("t"))).toEqual(ON);
});

test("running card waiting on a team question has no working signal", async () => {
  const page = await boot(state({ tasks: [task("t", "running")], runs: { t: running({ lead: "waiting" }, [question("q", { role: "lead" })]) } }));
  expect(quiet(page.card("t"))).toEqual(NONE);
});

test("running card waiting on a terminal question has no working signal", async () => {
  const page = await boot(state({
    tasks: [task("t", "running", { session: "s" })],
    sessions: [session("s", { working: true, status: "waiting" })], questions: [question("q", { sessionId: "s" })],
  }));
  expect(quiet(page.card("t"))).toEqual(NONE);
});

test("running card whose session is gone has no working signal", async () => {
  const page = await boot(state({ tasks: [task("t", "running", { session: "gone" })] }));
  expect(quiet(page.card("t"))).toEqual(NONE);
});

for (const status of ["backlog", "queued", "escalated", "stopped", "done", "pr", "closed"]) {
  test(`${status} card has no working signal, even with a working session`, async () => {
    const page = await boot(state({
      tasks: [task("team", status), task("term", status, { session: "s" })],
      sessions: [session("s", { working: true, status: "busy" })],
    }));
    expect(quiet(page.card("team"))).toEqual(NONE);
    expect(quiet(page.card("term"))).toEqual(NONE);
  });
}

test("live terminal card shows the working signal while the session works", async () => {
  const page = await boot(state({ sessions: [session("s", { working: true, status: "busy" })] }));
  expect(page.card("s:s").classList.contains("live")).toBe(true);
  expect(signal(page.card("s:s"))).toEqual(ON);
});

test("live terminal card that waits for the user has no working signal", async () => {
  const page = await boot(state({ sessions: [session("s", { working: true, status: "waiting" })] }));
  expect(quiet(page.card("s:s"))).toEqual(NONE);
});

/* ---------- จุดโปรเจกต์ ---------- */

const dotClasses = (el: El) => ({ busy: el.classList.contains("busy"), on: el.classList.contains("on") });

test("project dot is busy when the project is busy", async () => {
  const page = await boot(state({ projects: [project("p", { busy: true, sessions: 1 })] }));
  expect(dotClasses(page.dot("p"))).toEqual({ busy: true, on: false });
});

test("project dot is busy when one of its cards is really working", async () => {
  const page = await boot(state({
    projects: [project("p", { sessions: 1 }), project("other", { sessions: 1 }), project("team")],
    tasks: [task("t", "running", { session: "s" }), task("u", "running", { projectId: "team" })],
    runs: { u: running({ lead: "busy" }) },
    sessions: [session("s", { working: true, status: "busy" })],
  }));
  expect(dotClasses(page.dot("p"))).toEqual({ busy: true, on: false });
  expect(dotClasses(page.dot("team"))).toEqual({ busy: true, on: false });
  expect(dotClasses(page.dot("other"))).toEqual({ busy: false, on: true });
});

test("project dot is not busy for cards that are not really working", async () => {
  const page = await boot(state({
    projects: [project("asking", { sessions: 1 }), project("gone", { sessions: 1 }), project("done")],
    tasks: [
      task("a", "running", { projectId: "asking" }),
      task("g", "running", { projectId: "gone", session: "missing" }),
      task("d", "done", { projectId: "done" }),
    ],
    runs: { a: running({ lead: "waiting" }, [question("q", { role: "lead" })]) },
  }));
  expect(dotClasses(page.dot("asking"))).toEqual({ busy: false, on: true });
  expect(dotClasses(page.dot("gone"))).toEqual({ busy: false, on: true });
  expect(dotClasses(page.dot("done"))).toEqual({ busy: false, on: false });
});

test("project dot stops being busy when the session of its running card disappears", async () => {
  const data = { projects: [project("p", { sessions: 1 })], tasks: [task("t", "running", { session: "s" })] };
  const page = await boot(state({ ...data, sessions: [session("s", { working: true, status: "busy" })] }));
  expect(dotClasses(page.dot("p"))).toEqual({ busy: true, on: false });
  await page.redraw(state(data));
  expect(dotClasses(page.dot("p"))).toEqual({ busy: false, on: true });
});

/* ---------- แถบ terminal ---------- */

const strip = async (extra: object, tasks: object[] = []) => {
  const page = await boot(state({ tasks, sessions: [session("s", extra)] }));
  // แถบ terminal แสดงเมื่อเลือกโปรเจกต์ ซึ่งหน้าเลือกให้เองเมื่อจำไว้เป็น ""
  const item = page.$("#projects .item").find((e) => e.dataset.id === "p")!;
  item.onclick();
  const terms = page.$("#terms .term");
  expect(terms).toHaveLength(1);
  return terms[0]!.classList.contains("run");
};

test("terminal strip entry runs when connected and working", async () => {
  expect(await strip({ working: true, status: "busy" })).toBe(true);
  expect(await strip({ working: true, status: "busy", linked: false })).toBe(true);
});

test("terminal strip entry runs when connected and holding a running task", async () => {
  expect(await strip({}, [task("t", "running", { session: "s" })])).toBe(true);
});

test("terminal strip entry does not run when idle, waiting or not connected", async () => {
  expect(await strip({})).toBe(false);
  expect(await strip({ working: true, status: "waiting" })).toBe(false);
  expect(await strip({ status: "waiting" }, [task("t", "running", { session: "s" })])).toBe(false);
  expect(await strip({ working: true, status: "busy", linked: false, hooked: false })).toBe(false);
});

test("a pending question stops the glow everywhere while the session still reports busy", async () => {
  // hook ส่งคำถามมาก่อนที่สถานะของ session จะเปลี่ยนเป็น waiting
  const busy = session("s", { working: true, status: "busy" });
  for (const tasks of [[], [task("t", "running", { session: "s" })]]) for (const asked of [false, true]) {
    const page = await boot(state({ tasks, sessions: [busy], questions: asked ? [question("q", { sessionId: "s" })] : [] }));
    page.$("#projects .item").find((e) => e.dataset.id === "p")!.onclick();
    const label = asked ? "รอคุณตอบ" : "กำลังทำ";
    const term = page.$("#terms .term")[0]!;
    expect(term.textContent).toContain(label);
    expect(quiet(term)).toEqual(asked ? NONE : { run: true, now: 0, pulse: 1 });
    expect(signal(page.$("#board .card")[0]!)).toEqual(asked ? OFF : ON);
    // แท็บ Terminal ใช้แถวเดียวกับแผงของ session
    page.$("#tabTerm")[0]!.onclick();
    const bar = page.$("#sessions .agent .bar")[0]!;
    expect(bar.textContent).toContain(label);
    expect(bar.querySelectorAll(".pulse")).toHaveLength(asked ? 0 : 1);
  }
});

/* ---------- agent ในแผง ---------- */

/** เปิดแผงของการ์ดที่แท็บ "คำสั่ง" */
async function openLog(page: Awaited<ReturnType<typeof boot>>, id: string) {
  await page.open(id);
  page.$("#ptLog")[0]!.onclick();
  await page.redraw();
}

test("log tab pulses only the button of a busy agent, and stops when it stops", async () => {
  const members = ["busy", "idle", "waiting", "paused"].map((id) => ({ id, name: id, model: "sonnet", lead: id === "busy" }));
  const card = task("t", "running", { team: { ...team, members } });
  const page = await boot(state({ tasks: [card], runs: { t: running({ busy: "busy", idle: "idle", waiting: "waiting", paused: "paused" }) } }));
  await openLog(page, "t");
  const pulsing = () => page.$("#members .agents button").map((b) => [b.querySelector("b")!.textContent, b.querySelectorAll(".pulse").length]);
  expect(pulsing()).toEqual([["busy", 1], ["idle", 0], ["waiting", 0], ["paused", 0]]);
  await page.redraw(state({ tasks: [card], runs: { t: running({ busy: "idle", idle: "busy" }) } }));
  expect(pulsing()).toEqual([["busy", 0], ["idle", 1], ["waiting", 0], ["paused", 0]]);
});

/* ---------- จังหวะและ CSS ---------- */

interface Rule { selectors: string[]; body: Record<string, string>; reduced: boolean; order: number }

function rules(): Rule[] {
  const out: Rule[] = [];
  const walk = (css: string, reduced: boolean, keyframes = false) => {
    let depth = 0, head = 0, open = 0;
    for (let i = 0; i < css.length; i++) {
      if (css[i] === "{" && depth++ === 0) open = i;
      if (css[i] !== "}" || --depth > 0) continue;
      const selector = css.slice(head, open).trim();
      const inner = css.slice(open + 1, i);
      head = i + 1;
      if (selector.startsWith("@media")) walk(inner, reduced || /prefers-reduced-motion\s*:\s*reduce/.test(selector));
      else if (!selector.startsWith("@") && !keyframes) {
        const body = Object.fromEntries(inner.split(";").filter((d) => d.includes(":")).map((d) => [d.slice(0, d.indexOf(":")).trim(), d.slice(d.indexOf(":") + 1).trim()]));
        out.push({ selectors: selector.split(",").map((s) => s.trim()), body, reduced, order: out.length });
      }
    }
  };
  walk(web("style.css").replace(/\/\*[\s\S]*?\*\//g, ""), false);
  return out;
}

const glowRules = () => rules().filter((r) => !r.reduced && /\bglow\b/.test(`${r.body.animation ?? ""} ${r.body["animation-name"] ?? ""}`));

/** selector ของรัฐที่เรืองแสง ตัดส่วน ::before/::after ออกเพื่อจับคู่กับ element */
const pseudoOf = (selector: string) => selector.match(/::?(before|after)\b/)?.[1] ?? "";
const specificity = (selector: string) => (selector.match(/#[\w-]+/g)?.length ?? 0) * 100 + (selector.match(/\.[\w-]+|\[[^\]]*\]/g)?.length ?? 0) * 10
  + (selector.replace(/[#.:][\w-]+|\[[^\]]*\]/g, " ").match(/[a-z][\w-]*/gi)?.length ?? 0);

/** ทุกสัญญาณบนหน้าเดียว: การ์ด การ์ดสด แถบ terminal จุดโปรเจกต์ และแผง agent */
async function everything(now?: number) {
  const page = await boot(state({
    projects: [project("p", { busy: true, sessions: 2 })],
    tasks: [task("t", "running"), task("u", "running", { session: "s" })],
    runs: { t: running({ lead: "busy", dev: "idle" }) },
    sessions: [session("s", { working: true, status: "busy" }), session("live", { working: true, status: "busy" })],
  }), { now });
  page.$("#projects .item").find((e) => e.dataset.id === "p")!.onclick();
  await openLog(page, "t");
  return page;
}

type Page = Awaited<ReturnType<typeof everything>>;
const glowing = (page: Page) => page.document.body.all().flatMap((el) =>
  glowRules().flatMap((r) => r.selectors.filter((s) => el.matches(s)).map((selector) => ({ el, selector, order: r.order }))));

const regions = (page: Page) => ({
  team: page.card("t"),
  terminal: page.card("u"),
  live: page.card("s:live"),
  agent: page.$("#members .agents button")[0]!,
});

test("glowing elements keep the same phase across redraws", async () => {
  const page = await everything(START);
  const check = (label: string) => {
    for (const [name, region] of Object.entries(regions(page))) {
      // --beat ตั้งที่ตัวเรืองแสงเอง ลูกของมัน หรือบรรพบุรุษ (ตัวแปร CSS สืบทอดลงมา)
      const beats = [region, ...region.all()].filter((e) => e.beat);
      expect({ label, name, hasBeat: beats.length > 0 }).toEqual({ label, name, hasBeat: true });
    }
    const lit = glowing(page);
    expect(lit.length).toBeGreaterThan(0);
    const beaten = new Set(page.document.body.all().filter((e) => e.beat));
    for (const { el, selector } of lit) {
      let owner: El | null = el;
      while (owner && !owner.beat) owner = owner.parentNode;
      expect({ label, selector, hasBeat: !!owner }).toEqual({ label, selector, hasBeat: true });
    }
    for (const el of beaten) {
      const { value, at } = el.beat!;
      expect(value).toMatch(/^-\d+ms$/);
      expect({ label, element: el.className, phase: (at + parseInt(value)) % 2000 }).toEqual({ label, element: el.className, phase: 0 });
    }
  };
  check("first draw");
  const first = regions(page).team;
  page.clock.now = START + 3_456;
  await page.redraw();
  expect(regions(page).team === first && first.beat!.at !== START).toBe(false);
  check("second draw");
});

test("css defines a 2s glow animation offset by --beat", () => {
  expect(web("style.css")).toMatch(/@keyframes\s+glow\b/);
  const glow = glowRules();
  expect(glow.length).toBeGreaterThan(0);
  for (const rule of glow) {
    expect(`${rule.body.animation ?? ""} ${rule.body["animation-duration"] ?? ""}`).toMatch(/(^|[\s,])2s\b|\b2000ms\b/);
    const delays = rules().filter((r) => !r.reduced && r.selectors.some((s) => rule.selectors.includes(s)))
      .map((r) => `${r.body.animation ?? ""} ${r.body["animation-delay"] ?? ""}`).join(" ");
    expect(delays).toMatch(/var\(\s*--beat\s*,/);
  }
});

test("css turns the glow off under prefers-reduced-motion", async () => {
  const off = rules().filter((r) => r.reduced && /^none\b/.test(r.body.animation ?? r.body["animation-name"] ?? ""));
  expect(off.length).toBeGreaterThan(0);
  const lit = glowing(await everything());
  expect(lit.length).toBeGreaterThan(0);
  for (const { el, selector, order } of lit) {
    // ต้องชนะกฎที่เปิด animation ตาม cascade ไม่ใช่แค่มีอยู่ในไฟล์
    const wins = off.some((r) => r.selectors.some((s) => pseudoOf(s) === pseudoOf(selector) && el.matches(s)
      && (/!important/.test(r.body.animation ?? r.body["animation-name"]!) || specificity(s) > specificity(selector) || (specificity(s) === specificity(selector) && r.order > order))));
    expect({ selector, off: wins }).toEqual({ selector, off: true });
  }
});
