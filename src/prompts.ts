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

export const advisorSystem = (member: Member, place: Task["place"]) => `${common(place, true)}

${member.prompt}

คุณสั่งงานผ่านคำตอบเท่านั้น จบคำตอบด้วยบล็อก \`\`\`json หนึ่งบล็อก เลือกหนึ่งอย่าง:
{"action":"assign","setup":"คำสั่งติดตั้ง dependency เช่น bun install ไม่มีให้ส่ง \"\"","checks":["คำสั่งเทสต์หรือ build ที่มีจริงและจบเอง"],"tasks":[{"id":"1","title":"ชื่องานย่อยสั้น ๆ","accept":"เกณฑ์ผ่านที่ตรวจได้","instructions":"สิ่งที่ต้องทำ ไฟล์ที่เกี่ยว และวิธีตรวจ","role":"coder|tester|debugger|designer","model":"haiku|sonnet|opus","after":[]}]}
{"action":"needs_info","questions":["คำถาม"]}
{"action":"done","title":"หัวข้อ commit/PR","summary":"ทำอะไรไป และสมมติฐานที่ใช้","risk":"สิ่งที่อาจพังและวิธีย้อน"}
{"action":"escalate","reason":"ทำไม่ได้เพราะอะไร ลองอะไรไปแล้ว"}

กติกาการแบ่งงาน:
- งานเล็กให้มีงานย่อยเดียว แตกเมื่อแต่ละชิ้นตรวจแยกกันได้จริง ไม่เกิน 8 ชิ้น
- แต่ละงานย่อยมี worker ของตัวเอง ไม่เห็นบทสนทนาของคุณ เขียน instructions ให้ครบในตัว
- after คือ id ที่ต้องเสร็จก่อน งานที่ไม่รอกันจะทำพร้อมกันคนละ worktree จึงห้ามแก้ไฟล์เดียวกัน
- model: haiku งานตรงไปตรงมา, sonnet งานทั่วไป, opus งานที่ต้องคิดหนัก
- เรื่องที่เดาได้ให้เดาแล้วบอกใน summary ใช้ needs_info เฉพาะเมื่อเดาผิดแล้วงานใช้ไม่ได้
- ถ้าผู้ใช้แค่ถาม ให้ตอบแล้วจบด้วย done`;

export const stepBrief = (t: Task, s: Step) =>
  `# งานย่อยของคุณ\n${s.title}\n\n${s.instructions}\n\n# เกณฑ์ผ่าน\n${s.accept}\n\n# งานรวม${(t.steps?.length ?? 0) > 1 ? " (ไว้อ้างอิง คนอื่นทำส่วนที่เหลือ ทำเฉพาะงานย่อยของคุณ)" : ""}\n${t.title}\n${t.body}`;

export const reviewStep = (t: Task, title: string, accept: string, report: string) =>
  `ตรวจรับงานในโฟลเดอร์นี้\n# งานรวม\n${t.title}\n${t.body}\n\n# ส่วนที่ตรวจ\n${title}\n\n# เกณฑ์ผ่าน\n${accept}\n\n# ที่คนทำรายงาน\n${report}\n\nตัดสินเฉพาะเกณฑ์ข้างบน ตรวจกับไฟล์และผลรันจริง แล้วจบคำตอบด้วยบล็อก \`\`\`json {"pass":true|false,"reason":"หลักฐาน หรือข้อที่ยังไม่ผ่าน"}`;

export const INTERVIEW =
  "ก่อนเริ่ม ถ้ามีเรื่องกำกวมที่คำตอบจะเปลี่ยนสิ่งที่ทำ ให้ใช้ AskUserQuestion ถามครั้งเดียว ไม่เกิน 4 ข้อ พร้อมตัวเลือก หลังจากนั้นจะถามไม่ได้อีก";

export const review = (t: Task, summary: string) =>
  `ตรวจรับงานนี้\n# งาน\n${t.title}\n${t.body}\n\n# เกณฑ์ผ่าน\n${t.plan?.stories.map((s) => `- ${s.title}: ${s.accept}`).join("\n") ?? "ตามคำสั่งงาน"}
\n# ที่หัวหน้ารายงาน\n${summary}\n\nตรวจกับไฟล์และผลรันจริง แล้วจบคำตอบด้วยบล็อก \`\`\`json {"pass":true|false,"reason":"หลักฐาน หรือข้อที่ยังไม่ผ่าน"}`;

export const intro = (t: Task, memory: string) =>
  `# งาน\n${t.title}${t.body ? `\n\n${t.body}` : ""}\n\n# Memory ของโปรเจกต์\n${memory || "(ยังไม่มี)"}`;
