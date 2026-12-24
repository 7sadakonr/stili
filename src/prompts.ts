import type { Step, Task } from "./store";
import type { Member, Team } from "./teams";

export const common = (place: Task["place"], allowAll: boolean) =>
  `${place === "worktree" ? "คุณอยู่ใน git worktree แยกของงานนี้" : "คุณทำงานในโฟลเดอร์จริงของผู้ใช้ ห้าม commit หรือย้อนการแก้ไขที่ค้างอยู่เอง"}
ห้าม push หรือเปิด PR เอง (ระบบจัดการให้)
${allowAll
    ? `ใช้เครื่องมือได้เลยโดยไม่ต้องขออนุญาต คำสั่งที่กู้คืนไม่ได้จะถูกปฏิเสธ เมื่อถูกปฏิเสธห้ามหาทางหลบ
ไม่มีคนรอตอบ ตัดสินใจเองและบอกสมมติฐานที่ใช้ในรายงาน`
    : `ใช้คำสั่ง Bash ทีละคำสั่งง่าย ๆ เพื่อไม่ต้องรอคนอนุมัติ
ถ้าต้องให้คนตัดสินใจจริง ๆ ใช้ AskUserQuestion`}`;

function protocol(team: Team) {
  const list = team.members.filter((x) => !x.lead)
    .map((x) => `- ${x.id} (${x.name}${x.canEdit ? ", แก้ไฟล์ได้" : ", อ่านอย่างเดียว"}${x.reviewer ? ", ผู้ตรวจรับ" : ""}): ${x.prompt.split("\n")[0]}`).join("\n");
  return `ลูกทีมของคุณ:
${list}

คุณสั่งงานผ่านคำตอบเท่านั้น จบคำตอบทุกครั้งด้วยบล็อก \`\`\`json หนึ่งบล็อก เลือกหนึ่งอย่าง:
{"action":"plan","stories":[{"title":"งานย่อย","accept":"เกณฑ์ผ่านที่ตรวจได้"}],"checks":["คำสั่งเทสต์หรือ build ของโปรเจกต์นี้"]}
{"action":"dispatch","tasks":[{"to":"<id ลูกทีม>","instructions":"งานที่ให้ทำ พร้อมข้อมูลที่ต้องรู้และวิธีตรวจ"}]}
{"action":"done","title":"หัวข้อ commit/PR","summary":"ทำอะไรไป และตรวจอย่างไรได้ผลอย่างไร"}
{"action":"escalate","reason":"ทำไม่ได้เพราะอะไร ลองอะไรไปแล้ว"}
${team.verify ? `เริ่มงานด้วย plan หนึ่งครั้ง แล้วระบบจะให้ทำต่อทันทีโดยไม่รออนุมัติ
เมื่อคุณตอบ done ระบบจะรัน checks เอง${team.members.some((x) => x.reviewer) ? " และให้ผู้ตรวจรับเทียบเกณฑ์" : ""} ไม่ผ่านจะส่งผลกลับมาให้แก้
checks ต้องเป็นคำสั่งที่มีจริงและจบเอง ถ้าโปรเจกต์ไม่มีให้ส่ง []` : "plan ใช้เมื่องานมีหลายขั้น"}
งานใน dispatch เดียวกันทำพร้อมกันในโฟลเดอร์เดียว ห้ามแจกให้สองคนแก้ไฟล์เดียวกัน
ลูกทีมไม่เห็นบทสนทนาของคุณ เขียน instructions ให้ครบในตัว
ถ้าผู้ใช้แค่ถาม ให้ตอบแล้วจบด้วย done`;
}

export function system(member: Member, team: Team, place: Task["place"]): string {
  const parts = [common(place, team.allowAll !== false), member.prompt];
  if (member.lead && team.members.length > 1) parts.push(protocol(team));
  else if (!member.lead) parts.push("ทำเฉพาะงานที่ได้รับ แล้วรายงานผลตามจริง รวมถึงส่วนที่ทำไม่สำเร็จ");
  return parts.filter(Boolean).join("\n\n");
}

export const advisorSystem = (member: Member, place: Task["place"], mode: Task["mode"], size: number) => `${common(place, true)}

${member.prompt}

คุณสั่งงานผ่านคำตอบเท่านั้น จบคำตอบด้วยบล็อก \`\`\`json หนึ่งบล็อก เลือกหนึ่งอย่าง:
${mode === "goal" ? GOAL : ASSIGN(size)}
{"action":"needs_info","questions":["คำถาม"]}
{"action":"escalate","reason":"ทำไม่ได้เพราะอะไร ลองอะไรไปแล้ว"}

- เรื่องที่เดาได้ให้เดาแล้วบอกในคำตอบ ใช้ needs_info เฉพาะเมื่อเดาผิดแล้วงานใช้ไม่ได้`;

export const GOAL = `{"action":"cards","cards":[{"id":"1","title":"ชื่อการ์ดสั้น ๆ","body":"ต้องทำอะไร ไฟล์ที่เกี่ยว และเกณฑ์ว่าเสร็จ","priority":2,"after":[]}]}
งานนี้คือเป้าหมายใหญ่ ห้ามลงมือทำ ให้อ่านโค้ดแล้วแตกเป็นการ์ดบนบอร์ด:
- ไม่เกิน 12 ใบ แต่ละใบทำและรีวิวแยกเป็น PR ของตัวเองได้
- คนทำการ์ดไม่เห็นบทสนทนาของคุณ เขียน body ให้ครบในตัว
- priority: 1 ด่วน, 2 สูง, 3 ปกติ, 4 ต่ำ
- after คือ id ของการ์ดที่ต้อง merge ก่อน ใส่เท่าที่จำเป็นจริง และห้ามรอกันเป็นวง`;

/** คำตอบเมื่อโค้ดที่ต้องใช้อยู่ในการ์ดอื่น ใช้ทั้งทีมเบื้องหลังและ claude ใน terminal */
export const WAIT = `{"action":"wait","for":["รหัสการ์ด เช่น VOT-4"],"reason":"ต้องใช้ไฟล์อะไรจากการ์ดนั้น"}`;
export const WAIT_RULE = `โค้ดที่ต้องใช้อยู่ในการ์ดอื่นที่ยังไม่ merge ให้ตอบ wait ระบบจะพักการ์ดแล้วให้ทำต่อเองเมื่อใบนั้นเสร็จ ห้ามใช้ needs_info หรือ escalate เพื่อขอให้คน merge รหัสดูได้จากหัวข้อ "การ์ดอื่นที่ยังไม่ merge"`;

const ASSIGN = (size: number) => `{"action":"assign","setup":"คำสั่งติดตั้ง dependency เช่น bun install ไม่มีให้ส่ง \\"\\"","checks":["คำสั่งเทสต์หรือ build ที่มีจริงและจบเอง"],"tasks":[{"id":"1","title":"ชื่องานย่อยสั้น ๆ","accept":"เกณฑ์ผ่านที่ตรวจได้","instructions":"สิ่งที่ต้องทำ ไฟล์ที่เกี่ยว และวิธีตรวจ","role":"coder|tester|debugger|designer","after":[]}]}
{"action":"done","title":"หัวข้อ commit/PR","summary":"ทำอะไรไป และสมมติฐานที่ใช้","risk":"สิ่งที่อาจพังและวิธีย้อน","found":[{"title":"บั๊กหรืองานต่อที่เจอ","body":"รายละเอียดและหลักฐาน","priority":3}]}
${WAIT}

กติกาการแบ่งงาน:
- คุณเป็นคนคิดและวางแผน ลูกทีมเป็นคนลงมือทำตามแผน
- อ่านโค้ดจริงและตัดสินใจเรื่องการออกแบบให้จบก่อน assign อย่าโยนให้ลูกทีมเลือกเอง
- instructions ต้องบอกไฟล์และฟังก์ชันที่ต้องแก้ พฤติกรรมที่ต้องการ กรณีขอบ สิ่งที่ห้ามแตะ และวิธีตรวจ
- งานที่ยากให้แตกเป็นขั้นที่ชัดเจน
- งานเล็กให้มีงานย่อยเดียว แตกเมื่อแต่ละชิ้นตรวจแยกกันได้จริง ไม่เกิน 8 ชิ้น
- คุณมีลูกทีมทำพร้อมกันได้ ${size} คน งานย่อยที่เกินจะรอคิว
- แต่ละงานย่อยมี worker ของตัวเอง ไม่เห็นบทสนทนาของคุณ เขียน instructions ให้ครบในตัว
- after คือ id ที่ต้องเสร็จก่อน งานที่ไม่รอกันจะทำพร้อมกันคนละ worktree จึงห้ามแก้ไฟล์เดียวกัน
- ระบบ commit งานย่อยที่ผ่านแล้วเข้า branch ของงานเองเสมอ ห้ามตั้งเกณฑ์หรือสั่งงานเรื่อง git status, git add, commit หรือ HEAD และอย่าถือว่า commit เหล่านั้นผิดกติกา
- found ใส่เฉพาะเรื่องที่อยู่นอกขอบเขตงานนี้ซึ่งมีหลักฐานจากโค้ด ไม่เกิน 3 เรื่อง ไม่มีให้ส่ง [] ห้ามทำเอง ระบบจะเปิดการ์ดให้
- ${WAIT_RULE}
- ถ้าผู้ใช้แค่ถาม ให้ตอบแล้วจบด้วย done`;

/** ไฟล์แนบและ skill ของงาน ให้ agent เปิดอ่านเอง */
export const extras = (t: Task) =>
  (t.nearby ? `\n\n# การ์ดอื่นที่ยังไม่ merge (เลี่ยงการแก้ที่ไม่จำเป็นในไฟล์เหล่านี้ และเขียนให้รวมกันได้)\n${t.nearby}` : "") +
  (t.attachments?.length ? `\n\n# ไฟล์แนบ (เปิดดูด้วย Read ก่อนทำ)\n${t.attachments.map((f) => `- ${f.path}`).join("\n")}` : "") +
  (t.skills?.length ? `\n\n# ผู้ใช้สั่งให้ใช้ skill (Read ไฟล์แล้วทำตาม)\n${t.skills.map((f) => `- /${f.name}: ${f.path}`).join("\n")}` : "");

export const stepBrief = (t: Task, s: Step) =>
  `# งานย่อยของคุณ\n${s.title}\n\n${s.instructions}\n\n# เกณฑ์ผ่าน\n${s.accept}\n\n# งานรวม${(t.steps?.length ?? 0) > 1 ? " (ไว้อ้างอิง คนอื่นทำส่วนที่เหลือ ทำเฉพาะงานย่อยของคุณ)" : ""}\n${t.title}\n${t.body}${extras(t)}`;

export const reviewStep = (t: Task, title: string, accept: string, report: string) =>
  `ตรวจรับงานในโฟลเดอร์นี้\n# งานรวม\n${t.title}\n${t.body}${extras(t)}\n\n# ส่วนที่ตรวจ\n${title}\n\n# เกณฑ์ผ่าน\n${accept}\n\n# ที่คนทำรายงาน\n${report}\n\nตัดสินเฉพาะเกณฑ์ข้างบน ตรวจกับไฟล์และผลรันจริง แล้วจบคำตอบด้วยบล็อก \`\`\`json {"pass":true|false,"reason":"หลักฐาน หรือข้อที่ยังไม่ผ่าน"}`;

export const INTERVIEW =
  "ก่อนเริ่ม ถ้ามีเรื่องกำกวมที่คำตอบจะเปลี่ยนสิ่งที่ทำ ให้ใช้ AskUserQuestion ถามครั้งเดียว ไม่เกิน 4 ข้อ พร้อมตัวเลือก หลังจากนั้นจะถามไม่ได้อีก";

export const review = (t: Task, summary: string) =>
  `ตรวจรับงานนี้\n# งาน\n${t.title}\n${t.body}\n\n# เกณฑ์ผ่าน\n${t.plan?.stories.map((s) => `- ${s.title}: ${s.accept}`).join("\n") ?? "ตามคำสั่งงาน"}
\n# ที่หัวหน้ารายงาน\n${summary}\n\nตรวจกับไฟล์และผลรันจริง แล้วจบคำตอบด้วยบล็อก \`\`\`json {"pass":true|false,"reason":"หลักฐาน หรือข้อที่ยังไม่ผ่าน"}`;

export const intro = (t: Task, memory: string) =>
  `# งาน\n${t.title}${t.body ? `\n\n${t.body}` : ""}${extras(t)}\n\n# Memory ของโปรเจกต์\n${memory || "(ยังไม่มี)"}`;
