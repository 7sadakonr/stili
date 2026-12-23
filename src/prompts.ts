import type { Task } from "./store";
import type { Member } from "./teams";

const common = (place: Task["place"]) =>
  `${place === "worktree" ? "คุณอยู่ใน git worktree แยกของงานนี้" : "คุณทำงานในโฟลเดอร์จริงของผู้ใช้ ห้าม commit หรือย้อนการแก้ไขที่ค้างอยู่เอง"}
ห้าม push หรือเปิด PR เอง (ระบบจัดการให้)
ใช้คำสั่ง Bash ทีละคำสั่งง่าย ๆ เพื่อไม่ต้องรอคนอนุมัติ
ถ้าต้องให้คนตัดสินใจจริง ๆ ใช้ AskUserQuestion`;

function protocol(members: Member[]) {
  const list = members.filter((x) => !x.lead)
    .map((x) => `- ${x.id} (${x.name}${x.canEdit ? ", แก้ไฟล์ได้" : ", อ่านอย่างเดียว"}): ${x.prompt.split("\n")[0]}`).join("\n");
  return `ลูกทีมของคุณ:
${list}

คุณสั่งงานลูกทีมผ่านคำตอบเท่านั้น จบคำตอบทุกครั้งด้วยบล็อก \`\`\`json หนึ่งบล็อก เลือกหนึ่งอย่าง:
{"action":"dispatch","tasks":[{"to":"<id ลูกทีม>","instructions":"งานที่ให้ทำ พร้อมข้อมูลที่ต้องรู้และวิธีตรวจ"}]}
{"action":"done","title":"หัวข้อ commit/PR","summary":"ทำอะไรไป และตรวจอย่างไรได้ผลอย่างไร"}
{"action":"escalate","reason":"ทำไม่ได้เพราะอะไร ลองอะไรไปแล้ว"}
งานใน dispatch เดียวกันทำพร้อมกันในโฟลเดอร์เดียว ห้ามแจกให้สองคนแก้ไฟล์เดียวกัน
ลูกทีมไม่เห็นบทสนทนาของคุณ เขียน instructions ให้ครบในตัว
ถ้าผู้ใช้แค่ถาม ให้ตอบแล้วจบด้วย done`;
}

export function system(member: Member, members: Member[], place: Task["place"]): string {
  const parts = [common(place), member.prompt];
  if (member.lead && members.length > 1) parts.push(protocol(members));
  else if (!member.lead) parts.push("ทำเฉพาะงานที่ได้รับ แล้วรายงานผลตามจริง รวมถึงส่วนที่ทำไม่สำเร็จ");
  return parts.filter(Boolean).join("\n\n");
}

export const intro = (t: Task, memory: string) =>
  `# งาน\n${t.title}${t.body ? `\n\n${t.body}` : ""}\n\n# Memory ของโปรเจกต์\n${memory || "(ยังไม่มี)"}`;
