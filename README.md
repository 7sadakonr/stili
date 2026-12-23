# stili

plugin ของ Claude Code สำหรับควบคุม agent และทีม agent ผ่านเว็บบน localhost และดู/ตอบ session ของ Claude Code ที่เปิดอยู่ใน terminal

## ติดตั้ง

ต้องมี `claude` (login แล้ว), `bun` และ `git` ถ้าจะให้เปิด PR ต้องมี `gh` (login แล้ว)

```
/plugin marketplace add /path/to/stili
/plugin install stili@stili
```

หรือลองแบบไม่ติดตั้ง: `claude --plugin-dir /path/to/stili`

ติดตั้งหรืออัปเดตแล้ว ให้เปิด session ใน terminal ใหม่ hook ที่เชื่อมกับหน้าเว็บจึงจะเริ่มทำงาน

## ใช้งาน

| คำสั่ง | ทำอะไร |
|---|---|
| `/stili:web` | เพิ่มโปรเจกต์ปัจจุบัน เปิด server และหน้าเว็บ |
| `/stili:run <ทีม> <งาน>` | สั่งงานจาก terminal |
| `/stili:status` | ดูทีม งาน PR และงานที่ escalate |

## ทีม

มีมาให้ 3 ทีม แก้ ลบ หรือสร้างเพิ่มได้ที่ "จัดการทีม"

| ทีม | สมาชิก | เมื่อจบ |
|---|---|---|
| agent เดี่ยว | Agent | เก็บไว้ใน branch |
| ทีมพัฒนา | หัวหน้า, คนเขียน, คนเทสต์ | เก็บไว้ใน branch |
| ทีมแก้บั๊ก | Orchestrator, Worker, Advisor | เปิด PR |

- ทีมมีหัวหน้าหนึ่งคน หัวหน้าแบ่งงานให้ลูกทีมทำพร้อมกันในโฟลเดอร์เดียว แล้วตรวจผล ลูกทีมคุยกันเองไม่ได้
- คุยแทรกหรือหยุดสมาชิกคนไหนก็ได้ งานที่จบแล้วส่งข้อความเพื่อทำต่อได้ (ใช้ session เดิมของ claude)
- ทำพร้อมกันได้ 4 งาน งานในโฟลเดอร์จริงทำได้ทีละงานต่อโฟลเดอร์

## ที่ทำงาน

- **worktree แยก** (ค่าเริ่มต้น): server สร้าง `.stili/worktrees/<id>` บน branch `stili/<id>` เมื่อจบจะ commit ให้ ทีมที่ตั้ง "เปิด PR" จะ push และเปิด PR ทีมอื่นมีปุ่ม "เปิด PR" ให้กดเอง
- **โฟลเดอร์จริง**: agent แก้ไฟล์ของคุณโดยตรง ไม่ commit ให้ และ `git add/commit` ต้องขออนุมัติ ใช้กับโฟลเดอร์ที่ไม่ใช่ git ได้

## Session ใน terminal

แท็บ Terminal แสดง session จาก `claude agents --json` ของทุก config dir ที่เคยใช้ (`configDirs` ใน config.json) พร้อมสถานะ

session ที่เชื่อมแล้ว (โหลด plugin นี้และทำงานอย่างน้อยหนึ่งครั้งหลัง server เปิด) ทำได้เพิ่ม:

- อนุมัติคำขอสิทธิ์และตอบคำถามจากเว็บ dialog ใน terminal ยังอยู่ ตอบฝั่งไหนก่อนใช้ฝั่งนั้น
- ฝากข้อความ ส่งตอน agent ทำขั้นถัดไปหรือกำลังจบรอบ

ข้อจำกัด: ปลุก session ที่ว่างอยู่ไม่ได้, สั่งหยุดไม่ได้, ไม่แสดงบทสนทนาเต็ม ถ้า server ปิด hook จะไม่ทำอะไร

## ตั้งค่า

`~/.stili/config.json` (ใส่เฉพาะค่าที่จะเปลี่ยน)

```json
{ "maxTasks": 4, "compact": 400000, "summarizerModel": "haiku", "claudeConfigDir": "~/.claude-2" }
```

`claudeConfigDir` กำหนดบัญชีที่ agent ของ stili ใช้ ถ้าไม่ตั้งจะใช้ `CLAUDE_CONFIG_DIR` ของเทอร์มินัลที่เปิด server ส่วนทีมเก็บที่ `~/.stili/teams.json`

## สิทธิ์และความเสี่ยง

- agent ของ stili ทำเองได้: อ่านไฟล์ในโฟลเดอร์งาน, แก้ไฟล์ (เฉพาะสมาชิกที่เปิด "แก้ไฟล์ได้"), คำสั่งอ่านอย่างเดียว, คำสั่งเทสต์และ build และใน worktree แยกคือ `git add/commit`
- คำสั่งอื่นรอคุณกดอนุมัติบนเว็บ
- คำสั่งเทสต์และ build รันโค้ดของ repo บนเครื่องคุณโดยไม่มี sandbox และ agent แก้โค้ดนั้นได้ จึงควรใช้กับ repo ที่ไว้ใจ
- agent โหลด settings ของโปรเจกต์ (รวม hooks และ allow rules ใน `.claude/settings.json`) แต่ไม่โหลด settings ระดับ user
- server ฟังเฉพาะ `127.0.0.1` และต้องมี token จากลิงก์ที่ `/stili:web` พิมพ์ให้ ใครมีลิงก์นี้อนุมัติคำสั่งบนเครื่องคุณได้ อย่าส่งต่อ

## พัฒนา

`bun test`
