# สรุปสถาปัตยกรรม เทคโนโลยี และองค์ประกอบทั้งหมดของ Smart Switch Box WebApp

## 1. สถาปัตยกรรมระบบโดยรวม (System Architecture)
ระบบทำงานแบบ **Local-First Architecture** โดยเปิดให้เข้าถึงจากภายนอกผ่าน **Cloudflare Tunnel (HTTPS)** เพื่อความปลอดภัยและไม่ต้องเปิดพอร์ต (Port Forwarding) ที่เราเตอร์บ้าน

```text
[ ผู้ใช้: มือถือ / PC (PWA) ]
          │  HTTPS (REST API + HttpOnly Cookie)
          ▼
[ Cloudflare Tunnel (trycloudflare.com) ]
          │  HTTP (localhost:3000)
          ▼
[ Node.js / Express Server (server.js) ] ◄──► [ JSON Persistence (data.json) ]
          │  MQTT Publish/Subscribe
          ▼
[ Local MQTT Broker (127.0.0.1:1883) ]
          │  Topic: smartswitch/{deviceId}/{switchId}/cmd | calib | status
          ▼
[ Hardware: ESP32 + กลไก XYZ / มอเตอร์ N20 ]  (มี Mock Mode จำลองได้ขณะรอ Hardware)
```

---

## 2. เทคโนโลยีและไลบรารีที่ใช้ (Tech Stack)

| ส่วนประกอบ | เทคโนโลยี / เครื่องมือ | หน้าที่หลักในระบบ |
| :--- | :--- | :--- |
| **Frontend (Client)** | HTML5, CSS3, Vanilla JavaScript (ES6+) | สร้างหน้าเว็บแบบ Single Page Application (SPA) สลับมุมมอง 7 หน้าจอได้รวดเร็วโดยไม่ต้องรีโหลดหน้า |
| **PWA Support** | `manifest.json` + Service Worker (`sw.js`) | ติดตั้งลงหน้าจอมือถือเหมือนแอปจริง รองรับ Caching และทำงานผ่าน HTTPS |
| **UI & Typography** | Google Fonts (`Inter`, `Noto Sans Thai`) + CSS Glassmorphism | ดีไซน์สไตล์ Smart Home ทันสมัย รองรับหน้าจอมือถือ (Responsive) |
| **Backend (Server)** | Node.js + Express.js | ให้บริการไฟล์ Static (`public/`), REST API, Middleware ตรวจสิทธิ์ และตัวตั้งเวลา (`setInterval`) |
| **Authentication** | `jsonwebtoken` (JWT) + `cookie-parser` | ออก Access Token และ Refresh Token Rotation เพื่อยืนยันตัวตน |
| **Security & Crypto** | Node.js built-in `crypto` (SHA-256 + Salt) | เข้ารหัสรหัส PIN ก่อนจัดเก็บ (ไม่เก็บ Plain Text) |
| **Database / Storage** | Node.js built-in `fs` (`server/data.json`) | บันทึกข้อมูลผู้ใช้, เครื่อง, ค่า Calibration, ตารางเวลา และ Activity Log แบบถาวร |
| **IoT Communication** | `mqtt` (MQTT Client) | เชื่อมต่อ Local MQTT Broker เพื่อส่งคำสั่ง/รับสถานะกับ ESP32 แบบ Real-time |
| **Tunneling / HTTPS** | `cloudflared` (Cloudflare Tunnel) | สร้างอุโมงค์เชื่อมต่อ HTTPS จากภายนอกเข้าสู่ Local Server อย่างปลอดภัย |

---

## 3. ระบบความปลอดภัยและการควบคุมสิทธิ์ (Security & RBAC)

* **PIN Hashing (`SHA-256 + Salt`):**  
  รหัส PIN ของผู้ใช้ทุกคนถูกนำไปรวมกับ `PIN_SALT` แล้วทำ Hash ด้วยอัลกอริทึม SHA-256 ก่อนบันทึกลง `data.json`
* **JWT Access & Refresh Token Rotation:**
  * `accessToken` (อายุ 15 นาที): เก็บใน RAM ฝั่ง Client ส่งแนบมากับ Header `Authorization: Bearer` ทุกครั้งที่เรียก API
  * `refreshToken` (อายุ 7 วัน): ฝังใน Cookie แบบ `HttpOnly` + `SameSite=Strict` + `Secure` (เมื่อใช้ HTTPS) โดย **ทุกครั้งที่ขอ Token ใหม่ ระบบจะยกเลิกใบเก่าทิ้งทันที (Rotation)**
* **Rate Limiting (กัน Brute-Force):**  
  จำกัดการกรอก PIN ผิดได้ไม่เกิน 5 ครั้งต่อ IP หากเกินระบบจะล็อกชั่วคราว 60 วินาที (`HTTP 429 Too Many Requests`)
* **RBAC (Role-Based Access Control):**  
  ตรวจสอบสิทธิ์ผ่าน Middleware `requireAdmin` ฝั่ง Server:
  * **`admin`:** เพิ่ม/ลบ Member, รีเซ็ต PIN ให้ทุกคน, เพิ่ม/ลบเครื่อง, แก้ไข Calibration, สั่งสวิตช์, ตั้งเวลา, ดู Activity Log ทั้งหมด
  * **`member`:** สั่งสวิตช์, ตั้งเวลา, ดูค่า Calibration (Read-only), เปลี่ยน PIN ตัวเอง, ดู Activity Log เฉพาะบัญชีตนเอง

---

## 4. การออกแบบกลไกและการสื่อสาร (Mechanism & MQTT Protocol)

* **การคำนวณพิกัด ON/OFF อัตโนมัติ (แบบ A):**  
  เก็บค่ากลางปุ่ม $(X, Y)$, ระยะกด $Z$, แรงกด `force`, และระยะชดเชย `offsetY` แล้วคำนวณจุดกดเป้าหมายฝั่ง Server พร้อมจำกัดขอบเขตด้วย **Software Limits (`clamp`)**:
  * สั่ง **`ON`** $\rightarrow$ `targetY = clamp(y + offsetY)`
  * สั่ง **`OFF`** $\rightarrow$ `targetY = clamp(y - offsetY)`

* **โครงสร้าง MQTT Topic (Multi-Device):**
  * **ส่งคำสั่งกดปุ่ม:** `smartswitch/{deviceId}/{switchId}/cmd` $\rightarrow$ Payload JSON `{ action, x, y, z, force }`
  * **ส่งค่า Calibration:** `smartswitch/{deviceId}/{switchId}/calib`
  * **รับสถานะกลับจากกล่อง:** `smartswitch/{deviceId}/{switchId}/status`

---

## 5. โครงสร้างไฟล์หลักของโปรเจกต์

```text
smart-switch-hub/
├── server/
│   ├── server.js       # Backend API, Auth, RBAC, MQTT, Scheduler
│   └── data.json       # ฐานข้อมูล JSON (users, devices, schedules, activityLogs)
└── public/
    ├── index.html      # โครงสร้าง UI ทั้ง 7 Views (Login, Menu, Devices, Control, Logs, Users, MyPIN)
    ├── app.js          # Logic ฝั่ง Client, Auto-Refresh Token, Polling สถานะ
    ├── sw.js           # Service Worker สำหรับ PWA
    └── manifest.json   # ข้อมูลไอคอนและชื่อแอปสำหรับติดตั้งบนมือถือ
```
