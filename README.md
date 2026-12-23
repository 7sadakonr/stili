# stili

plugin ของ Claude Code สำหรับรับ bug report ให้ทีม agent แก้ แล้วเปิด draft PR รอรีวิว ควบคุมผ่านเว็บบน localhost

## ติดตั้ง

ต้องมี `claude` (login แล้ว), `bun`, `git` และ `gh` (login แล้ว)

```
/plugin marketplace add /path/to/stili
/plugin install stili@stili
```

หรือลองแบบไม่ติดตั้ง: `claude --plugin-dir /path/to/stili`

## ใช้งาน

| คำสั่ง | ทำอะไร |
|---|---|
| `/stili:web` | เพิ่มโปรเจกต์ปัจจุบัน เปิด server และ dashboard |
| `/stili:bug <อาการ>` | ใส่ bug เข้าคิว |
| `/stili:status` | ดูคิว draft PR และงานที่ escalate |

GitHub issue ที่เปิดอยู่และติด label `stili` จะเข้าคิวเอง (เช็กทุก 60 วินาที)

## ทำงานอย่างไร

1. server หยิบงานเก่าสุดทีละงาน สร้าง worktree ที่ `.stili/worktrees/<id>` บน branch `stili/<id>`
2. Orchestrator ทำซ้ำและหา root cause จ่ายให้ Worker ถาม Advisor ได้ แล้วตรวจผลเอง
3. ผ่าน: server commit, push branch `stili/<id>` และเปิด draft PR
4. ไม่ผ่านครบ 3 รอบ เกิน 30 นาที (ไม่นับเวลารอคุณตอบ) หรือทำซ้ำไม่ได้: escalate
5. จดผลลง `.stili/memory.md` ให้งานถัดไปอ่าน

แต่ละบทบาทเป็น `claude -p` คนละ process จึงคุย หยุด และดูแยกตัวได้ ส่วน Summarizer สรุปสถานะทุก 30 วินาที

## ตั้งค่า

`~/.stili/config.json` (ใส่เฉพาะค่าที่จะเปลี่ยน)

```json
{ "label": "stili", "maxRounds": 3, "maxMinutes": 30, "compact": 400000,
  "models": { "orchestrator": "opus", "worker": "sonnet", "advisor": "opus", "summarizer": "haiku" } }
```

`claudeConfigDir` กำหนดบัญชีที่ agent ทุกตัวใช้ เช่น `"~/.claude-2"` ถ้าไม่ตั้ง จะใช้ `CLAUDE_CONFIG_DIR` ของเทอร์มินัลที่เปิด server

## สิทธิ์และความเสี่ยง

- อัตโนมัติ: อ่านและแก้ไฟล์ใน worktree, คำสั่งอ่านอย่างเดียว, `git add/commit`, คำสั่งเทสต์และ build
- คำสั่งอื่นรอคุณกดอนุมัติบนเว็บ
- คำสั่งเทสต์และ build รันโค้ดของ repo บนเครื่องคุณโดยไม่มี sandbox และ agent แก้โค้ดนั้นได้ จึงควรใช้กับ repo ที่ไว้ใจ และติด label `stili` เฉพาะ issue ที่อ่านแล้ว
- agent โหลด settings ของโปรเจกต์ (รวม hooks และ allow rules ใน `.claude/settings.json`) แต่ไม่โหลด settings ระดับ user
- server ฟังเฉพาะ `127.0.0.1` และต้องมี token จากลิงก์ที่ `/stili:web` พิมพ์ให้

## พัฒนา

`bun test`
