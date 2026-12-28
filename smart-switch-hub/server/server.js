const express = require('express');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const crypto = require('crypto');
const mqtt = require('mqtt');
const fs = require('fs');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, '../public')));

const ACCESS_SECRET = 'smart-switch-access-secret-2026';
const REFRESH_SECRET = 'smart-switch-refresh-secret-2026';
const PIN_SALT = 'smartswitch_salt_2026';
const DATA_FILE = path.join(__dirname, 'data.json');
const validRefreshTokens = new Set();

function hashPin(pin) {
  return crypto.createHash('sha256').update(PIN_SALT + String(pin)).digest('hex');
}

const LIMITS = { x: [0, 120], y: [0, 80], z: [0, 25], offsetY: [2, 25], force: [10, 100] };

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, Number(val) || min));
}

function createDefaultDevice(id, name, location) {
  return {
    id,
    name,
    location,
    battery: 88,
    switchStates: { 1: 'OFF', 2: 'OFF', 3: 'OFF' },
    calibration: {
      1: { name: 'ไฟหน้าห้อง', x: 20, y: 40, z: 12, offsetY: 10, force: 60 },
      2: { name: 'ไฟกลางห้อง', x: 60, y: 40, z: 12, offsetY: 10, force: 60 },
      3: { name: 'ไฟระเบียง', x: 100, y: 40, z: 12, offsetY: 10, force: 60 }
    },
    schedules: []
  };
}

// ==========================================
// 1. JSON File Persistence (บันทึก/โหลดอัตโนมัติ)
// ==========================================
let db = {
  users: [
    { username: 'admin', displayName: 'แอดมิน (เจ้าของบ้าน)', role: 'admin', pinHash: hashPin('1234') },
    { username: 'member1', displayName: 'สมาชิก 1', role: 'member', pinHash: hashPin('5678') }
  ],
  devices: {
    'box-1': createDefaultDevice('box-1', 'กล่องชั้น 1', 'ห้องนั่งเล่น'),
    'box-2': createDefaultDevice('box-2', 'กล่องชั้น 2', 'ห้องนอนใหญ่')
  },
  activityLogs: []
};

function loadData() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = fs.readFileSync(DATA_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed.users && parsed.devices && parsed.activityLogs) {
        db = parsed;
        console.log(`Loaded data from ${DATA_FILE} (${db.users.length} users, ${Object.keys(db.devices).length} devices)`);
        return;
      }
    }
  } catch (err) {
    console.error('Failed to load data.json, using defaults:', err.message);
  }
  saveData();
}

function saveData() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to save data.json:', err.message);
  }
}

loadData();

function addLog(username, actionType, detail, deviceName = '-') {
  db.activityLogs.unshift({
    id: Date.now() + Math.random().toString(36).slice(2, 6),
    time: new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' }),
    username,
    deviceName,
    actionType,
    detail
  });
  if (db.activityLogs.length > 300) db.activityLogs.pop();
  saveData();
}

// ==========================================
// 2. Rate Limiting & Auth Middleware (RBAC)
// ==========================================
const loginAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCK_TIME_MS = 60 * 1000;

function checkRateLimit(req, res, next) {
  const ip = req.ip || req.connection.remoteAddress;
  const record = loginAttempts.get(ip);
  if (record && record.lockUntil > Date.now()) {
    const waitSec = Math.ceil((record.lockUntil - Date.now()) / 1000);
    return res.status(429).json({ error: `กรอกผิดเกินกำหนด กรุณารอ ${waitSec} วินาที` });
  }
  next();
}

function verifyAccessToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'No access token' });
  jwt.verify(token, ACCESS_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Token expired or invalid' });
    req.user = user;
    next();
  });
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ error: 'เฉพาะ Admin เท่านั้นที่ทำรายการนี้ได้' });
  }
  next();
}

// ==========================================
// 3. MQTT Broker
// ==========================================
const mqttClient = mqtt.connect('mqtt://127.0.0.1:1883', { reconnectPeriod: 5000 });
let mqttConnected = false;

mqttClient.on('connect', () => {
  mqttConnected = true;
  console.log('Connected to MQTT Broker');
  mqttClient.subscribe('smartswitch/+/+/status');
});
mqttClient.on('error', () => { mqttConnected = false; });

mqttClient.on('message', (topic, message) => {
  const parts = topic.split('/');
  const devId = parts[1];
  const btnId = parts[2];
  if (db.devices[devId] && db.devices[devId].switchStates[btnId] !== undefined) {
    db.devices[devId].switchStates[btnId] = message.toString();
    saveData();
  }
});

// ==========================================
// Auth Routes
// ==========================================
app.post('/api/login', checkRateLimit, (req, res) => {
  const ip = req.ip || req.connection.remoteAddress;
  const { username, pin } = req.body;
  const cleanUser = String(username || '').trim().toLowerCase();
  const userObj = db.users.find((u) => u.username === cleanUser);

  if (!userObj || !pin || hashPin(pin) !== userObj.pinHash) {
    const rec = loginAttempts.get(ip) || { count: 0, lockUntil: 0 };
    rec.count += 1;
    if (rec.count >= MAX_ATTEMPTS) {
      rec.lockUntil = Date.now() + LOCK_TIME_MS;
      rec.count = 0;
    }
    loginAttempts.set(ip, rec);
    const remain = MAX_ATTEMPTS - rec.count;
    return res.status(401).json({
      error: rec.lockUntil > Date.now()
        ? 'กรอกผิดครบ 5 ครั้ง ระบบล็อกชั่วคราว 60 วินาที'
        : `ชื่อผู้ใช้หรือรหัส PIN ไม่ถูกต้อง (เหลือโอกาสอีก ${remain} ครั้ง)`
    });
  }

  loginAttempts.delete(ip);
  const payload = { username: userObj.username, displayName: userObj.displayName, role: userObj.role };
  const accessToken = jwt.sign(payload, ACCESS_SECRET, { expiresIn: '15m' });
  const refreshToken = jwt.sign(payload, REFRESH_SECRET, { expiresIn: '7d' });
  validRefreshTokens.add(refreshToken);

  res.cookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure: req.protocol === 'https',
    sameSite: 'strict',
    maxAge: 7 * 24 * 60 * 60 * 1000
  });

  addLog(userObj.username, 'LOGIN', 'เข้าสู่ระบบสำเร็จ');
  res.json({ accessToken, user: payload });
});

app.post('/api/refresh', (req, res) => {
  const oldRefreshToken = req.cookies.refreshToken;
  if (!oldRefreshToken || !validRefreshTokens.has(oldRefreshToken)) {
    return res.status(403).json({ error: 'Invalid refresh token' });
  }
  jwt.verify(oldRefreshToken, REFRESH_SECRET, (err, user) => {
    if (err) {
      validRefreshTokens.delete(oldRefreshToken);
      return res.status(403).json({ error: 'Refresh token expired' });
    }
    validRefreshTokens.delete(oldRefreshToken);
    const current = db.users.find((u) => u.username === user.username);
    if (!current) return res.status(403).json({ error: 'User deleted' });

    const payload = { username: current.username, displayName: current.displayName, role: current.role };
    const newAccessToken = jwt.sign(payload, ACCESS_SECRET, { expiresIn: '15m' });
    const newRefreshToken = jwt.sign(payload, REFRESH_SECRET, { expiresIn: '7d' });
    validRefreshTokens.add(newRefreshToken);

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: req.protocol === 'https',
      sameSite: 'strict',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
    res.json({ accessToken: newAccessToken, user: payload });
  });
});

app.post('/api/logout', (req, res) => {
  validRefreshTokens.delete(req.cookies.refreshToken);
  res.clearCookie('refreshToken');
  res.json({ message: 'Logged out' });
});

// เปลี่ยน PIN ของตัวเอง (ใช้ได้ทั้ง Admin & Member)
app.post('/api/me/pin', verifyAccessToken, (req, res) => {
  const { oldPin, newPin } = req.body;
  const userObj = db.users.find((u) => u.username === req.user.username);
  if (!userObj) return res.status(404).json({ error: 'ไม่พบผู้ใช้' });
  if (hashPin(oldPin) !== userObj.pinHash) return res.status(400).json({ error: 'PIN เดิมไม่ถูกต้อง' });
  if (!/^\d{4,6}$/.test(String(newPin || ''))) return res.status(400).json({ error: 'PIN ใหม่ต้องเป็นตัวเลข 4–6 หลัก' });

  userObj.pinHash = hashPin(newPin);
  addLog(req.user.username, 'CHANGE_PIN', 'เปลี่ยนรหัส PIN ของตัวเอง');
  res.json({ status: 'updated' });
});

// ==========================================
// Admin User Management Routes (RBAC)
// ==========================================
app.get('/api/users', verifyAccessToken, requireAdmin, (req, res) => {
  res.json(db.users.map(({ username, displayName, role }) => ({ username, displayName, role })));
});

app.post('/api/users', verifyAccessToken, requireAdmin, (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const displayName = String(req.body.displayName || '').trim().slice(0, 30);
  const role = req.body.role === 'admin' ? 'admin' : 'member';
  const pin = String(req.body.pin || '');

  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    return res.status(400).json({ error: 'Username ต้องเป็น a-z, 0-9 หรือ _ (3–20 ตัว)' });
  }
  if (!/^\d{4,6}$/.test(pin)) {
    return res.status(400).json({ error: 'PIN ต้องเป็นตัวเลข 4–6 หลัก' });
  }
  if (db.users.some((u) => u.username === username)) {
    return res.status(409).json({ error: 'Username นี้มีอยู่แล้ว' });
  }

  db.users.push({ username, displayName: displayName || username, role, pinHash: hashPin(pin) });
  addLog(req.user.username, 'USER_ADD', `เพิ่มบัญชี ${username} (${role})`);
  res.json({ status: 'created' });
});

app.put('/api/users/:username/pin', verifyAccessToken, requireAdmin, (req, res) => {
  const target = db.users.find((u) => u.username === req.params.username);
  if (!target) return res.status(404).json({ error: 'ไม่พบผู้ใช้' });
  const newPin = String(req.body.pin || '');
  if (!/^\d{4,6}$/.test(newPin)) return res.status(400).json({ error: 'PIN ต้องเป็นตัวเลข 4–6 หลัก' });

  target.pinHash = hashPin(newPin);
  addLog(req.user.username, 'USER_RESET_PIN', `รีเซ็ต PIN ของ ${target.username}`);
  res.json({ status: 'updated' });
});

app.delete('/api/users/:username', verifyAccessToken, requireAdmin, (req, res) => {
  const targetUser = req.params.username;
  if (targetUser === req.user.username) {
    return res.status(400).json({ error: 'ไม่สามารถลบบัญชีตัวเองได้' });
  }
  const idx = db.users.findIndex((u) => u.username === targetUser);
  if (idx === -1) return res.status(404).json({ error: 'ไม่พบผู้ใช้' });

  db.users.splice(idx, 1);
  addLog(req.user.username, 'USER_DEL', `ลบบัญชี ${targetUser}`);
  res.json({ status: 'deleted' });
});

// ==========================================
// Device Management Routes
// ==========================================
app.get('/api/devices', verifyAccessToken, (req, res) => {
  const list = Object.values(db.devices).map((d) => ({
    id: d.id,
    name: d.name,
    location: d.location,
    battery: d.battery,
    onCount: Object.values(d.switchStates).filter((s) => s === 'ON').length
  }));
  res.json({ devices: list, mqttConnected });
});

app.post('/api/devices', verifyAccessToken, requireAdmin, (req, res) => {
  const cleanName = String(req.body.name || '').trim().slice(0, 30);
  const cleanLoc = String(req.body.location || 'ไม่ระบุตำแหน่ง').trim().slice(0, 30);
  if (!cleanName) return res.status(400).json({ error: 'กรุณาระบุชื่อเครื่อง' });

  const id = `box-${Date.now().toString().slice(-5)}`;
  db.devices[id] = createDefaultDevice(id, cleanName, cleanLoc);
  addLog(req.user.username, 'ADD_DEVICE', `เพิ่มเครื่องใหม่ (${cleanLoc})`, cleanName);
  res.json({ status: 'created', device: db.devices[id] });
});

app.delete('/api/devices/:devId', verifyAccessToken, requireAdmin, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  const devName = dev.name;
  delete db.devices[req.params.devId];
  addLog(req.user.username, 'DEL_DEVICE', `ลบเครื่องออกจากระบบ`, devName);
  res.json({ status: 'deleted' });
});

// ==========================================
// Per-Device Control / Calibration / Schedule
// ==========================================
app.get('/api/devices/:devId/status', verifyAccessToken, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  const names = { 1: dev.calibration[1].name, 2: dev.calibration[2].name, 3: dev.calibration[3].name };
  res.json({ ...dev.switchStates, names, battery: dev.battery, deviceName: dev.name, mqttConnected });
});

app.post('/api/devices/:devId/switch/:id', verifyAccessToken, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  const id = req.params.id;
  const action = req.body.action;
  if (!['1', '2', '3'].includes(id) || !['ON', 'OFF'].includes(action)) {
    return res.status(400).json({ error: 'Invalid command' });
  }
  const c = dev.calibration[id];
  const targetY = clamp(action === 'ON' ? c.y + c.offsetY : c.y - c.offsetY, LIMITS.y[0], LIMITS.y[1]);
  const payload = { action, x: c.x, y: targetY, z: c.z, force: c.force };

  if (mqttConnected) mqttClient.publish(`smartswitch/${dev.id}/${id}/cmd`, JSON.stringify(payload));
  else dev.switchStates[id] = action;

  addLog(req.user.username, `SWITCH_${action}`, `สั่ง ${action} ที่ "${c.name}" (X:${c.x}, Y:${targetY})`, dev.name);
  res.json({ status: 'sent', switch: id, action, target: payload, mock: !mqttConnected });
});

app.get('/api/devices/:devId/calibration', verifyAccessToken, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  res.json({ calibration: dev.calibration, limits: LIMITS });
});

app.post('/api/devices/:devId/calibration/:id', verifyAccessToken, requireAdmin, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  const id = req.params.id;
  if (!['1', '2', '3'].includes(id)) return res.status(400).json({ error: 'Invalid switch ID' });

  const { name, x, y, z, offsetY, force } = req.body;
  const cleanName = String(name || '').trim().slice(0, 30) || `สวิตช์ ${id}`;

  dev.calibration[id] = {
    name: cleanName,
    x: clamp(x, LIMITS.x[0], LIMITS.x[1]),
    y: clamp(y, LIMITS.y[0], LIMITS.y[1]),
    z: clamp(z, LIMITS.z[0], LIMITS.z[1]),
    offsetY: clamp(offsetY, LIMITS.offsetY[0], LIMITS.offsetY[1]),
    force: clamp(force, LIMITS.force[0], LIMITS.force[1])
  };
  if (mqttConnected) mqttClient.publish(`smartswitch/${dev.id}/${id}/calib`, JSON.stringify(dev.calibration[id]));

  addLog(req.user.username, 'CALIBRATE', `แก้ไขสวิตช์ ${id} เป็น "${cleanName}" (X:${dev.calibration[id].x}, Y:${dev.calibration[id].y}, Offset:±${dev.calibration[id].offsetY})`, dev.name);
  res.json({ status: 'saved', id, data: dev.calibration[id] });
});

app.get('/api/devices/:devId/schedules', verifyAccessToken, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  res.json(dev.schedules);
});

app.post('/api/devices/:devId/schedules', verifyAccessToken, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  const { switchId, action, time } = req.body;
  if (!['1', '2', '3'].includes(String(switchId)) || !['ON', 'OFF'].includes(action) || !/^\d{2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: 'ข้อมูลตารางเวลาไม่ถูกต้อง' });
  }
  const newItem = { id: Date.now().toString(), switchId: String(switchId), action, time, enabled: true };
  dev.schedules.push(newItem);
  addLog(req.user.username, 'SCHEDULE_ADD', `ตั้งเวลา ${time} ให้ "${dev.calibration[switchId].name}" → ${action}`, dev.name);
  res.json(newItem);
});

app.delete('/api/devices/:devId/schedules/:id', verifyAccessToken, (req, res) => {
  const dev = db.devices[req.params.devId];
  if (!dev) return res.status(404).json({ error: 'ไม่พบเครื่องนี้' });
  dev.schedules = dev.schedules.filter((s) => s.id !== req.params.id);
  addLog(req.user.username, 'SCHEDULE_DEL', `ลบตารางเวลา #${req.params.id.slice(-4)}`, dev.name);
  res.json({ status: 'deleted' });
});

// ==========================================
// Activity Logs Route (Admin ดูทั้งหมด / Member ดูเฉพาะของตัวเอง)
// ==========================================
app.get('/api/logs', verifyAccessToken, (req, res) => {
  if (req.user.role === 'admin') {
    res.json(db.activityLogs);
  } else {
    res.json(db.activityLogs.filter((l) => l.username === req.user.username));
  }
});

// เช็คตารางเวลาของทุกเครื่องทุก 60 วินาที
setInterval(() => {
  const hhmm = new Date().toTimeString().slice(0, 5);
  Object.values(db.devices).forEach((dev) => {
    dev.schedules.forEach((s) => {
      if (s.enabled && s.time === hhmm) {
        const c = dev.calibration[s.switchId];
        const targetY = clamp(s.action === 'ON' ? c.y + c.offsetY : c.y - c.offsetY, LIMITS.y[0], LIMITS.y[1]);
        const payload = { action: s.action, x: c.x, y: targetY, z: c.z, force: c.force };
        if (mqttConnected) mqttClient.publish(`smartswitch/${dev.id}/${s.switchId}/cmd`, JSON.stringify(payload));
        dev.switchStates[s.switchId] = s.action;
        addLog('system (schedule)', `SWITCH_${s.action}`, `ตั้งเวลาทำงานอัตโนมัติที่ "${c.name}" → ${s.action}`, dev.name);
      }
    });
  });
}, 60 * 1000);

app.listen(3000, () => console.log('Smart Switch Server running on http://localhost:3000'));