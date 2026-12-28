let accessToken = null;
let currentUser = null;
let activeDeviceId = null;
let pollTimer = null;
let calibData = {};
let switches = [
  { id: 1, name: 'ไฟหน้าห้อง', state: 'OFF', feedback: 'พร้อมทำงาน' },
  { id: 2, name: 'ไฟกลางห้อง', state: 'OFF', feedback: 'พร้อมทำงาน' },
  { id: 3, name: 'ไฟระเบียง', state: 'OFF', feedback: 'พร้อมทำงาน' }
];

function isAdmin() {
  return currentUser && currentUser.role === 'admin';
}

function showView(viewName) {
  if (pollTimer && viewName !== 'control') { clearInterval(pollTimer); pollTimer = null; }
  ['login', 'menu', 'devices', 'control', 'logs', 'users', 'mypin'].forEach((v) => {
    document.getElementById(`view-${v}`).classList.toggle('hidden', v !== viewName);
  });
}

function applyRoleUI() {
  document.getElementById('menuUserText').textContent = `${currentUser.displayName} (${currentUser.username})`;
  const roleTag = document.getElementById('menuRoleTag');
  roleTag.textContent = currentUser.role;
  roleTag.className = `role-tag ${isAdmin() ? '' : 'member'}`;

  document.getElementById('menuUsersBtn').classList.toggle('hidden', !isAdmin());
  document.getElementById('addDeviceCard').classList.toggle('hidden', !isAdmin());
  document.getElementById('menuLogDesc').textContent = isAdmin()
    ? 'ดูประวัติการใช้งานของทุกคนในบ้าน'
    : 'ดูประวัติการใช้งานเฉพาะบัญชีของคุณ';

  const calibEditable = isAdmin();
  document.getElementById('calibReadonlyNote').classList.toggle('hidden', calibEditable);
  document.getElementById('saveCalibBtn').classList.toggle('hidden', !calibEditable);
  ['calibName', 'calibX', 'calibY', 'calibOffsetY', 'calibZ', 'calibForce'].forEach((id) => {
    document.getElementById(id).disabled = !calibEditable;
  });
}

async function apiFetch(url, options = {}) {
  options.headers = {
    ...options.headers,
    'Content-Type': 'application/json',
    ...(accessToken ? { 'Authorization': `Bearer ${accessToken}` } : {})
  };
  let res = await fetch(url, options);
  if (res.status === 401 || res.status === 403) {
    // ถ้าเป็น 403 จาก RBAC (ไม่มีสิทธิ์ Admin) ไม่ต้องบังคับ Refresh/Logout
    const clone = res.clone();
    const errData = await clone.json().catch(() => ({}));
    if (res.status === 403 && errData.error && errData.error.includes('Admin')) {
      return res;
    }
    const r = await fetch('/api/refresh', { method: 'POST' });
    if (r.ok) {
      const data = await r.json();
      accessToken = data.accessToken;
      currentUser = data.user;
      applyRoleUI();
      options.headers['Authorization'] = `Bearer ${accessToken}`;
      res = await fetch(url, options);
    } else {
      showView('login');
      throw new Error('Session expired');
    }
  }
  return res;
}

// Login / Logout
document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const errEl = document.getElementById('loginError');
  errEl.textContent = '';
  const username = document.getElementById('usernameInput').value.trim();
  const pin = document.getElementById('pinInput').value.trim();
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, pin })
    });
    const data = await res.json();
    if (!res.ok) { errEl.textContent = data.error || 'เข้าสู่ระบบไม่สำเร็จ'; return; }
    accessToken = data.accessToken;
    currentUser = data.user;
    applyRoleUI();
    showView('menu');
  } catch {
    errEl.textContent = 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้';
  }
});

window.logout = async function () {
  await fetch('/api/logout', { method: 'POST' });
  accessToken = null;
  currentUser = null;
  document.getElementById('pinInput').value = '';
  showView('login');
};

// Devices Flow
window.openDevices = async function () {
  showView('devices');
  const res = await apiFetch('/api/devices');
  const data = await res.json();
  document.getElementById('deviceList').innerHTML = data.devices.length
    ? data.devices.map((d) => `
      <div class="device-item">
        <div class="device-info" onclick="selectDevice('${d.id}', '${d.name}')">
          <h3>${d.name}</h3>
          <p>📍 ${d.location} • แบตเตอรี่ ${d.battery}%</p>
        </div>
        <span class="pill ${d.onCount > 0 ? 'active' : ''}">เปิด ${d.onCount}/3</span>
        ${isAdmin() ? `<button class="btn-del" onclick="deleteDevice('${d.id}', '${d.name}')">ลบ</button>` : ''}
      </div>
    `).join('')
    : '<p class="footer-note">ยังไม่มีกล่องสวิตช์ในระบบ</p>';
};

window.addDevice = async function () {
  const name = document.getElementById('newDevName').value.trim();
  const location = document.getElementById('newDevLoc').value.trim();
  if (!name) return;
  const res = await apiFetch('/api/devices', { method: 'POST', body: JSON.stringify({ name, location }) });
  if (res.ok) {
    document.getElementById('newDevName').value = '';
    document.getElementById('newDevLoc').value = '';
    openDevices();
  }
};

window.deleteDevice = async function (devId, devName) {
  if (!confirm(`ต้องการลบเครื่อง "${devName}" ใช่หรือไม่?`)) return;
  const res = await apiFetch(`/api/devices/${devId}`, { method: 'DELETE' });
  if (res.ok) openDevices();
};

window.selectDevice = function (devId, devName) {
  activeDeviceId = devId;
  document.getElementById('activeDevTitle').textContent = devName;
  showView('control');
  fetchStatus();
  fetchSchedules();
  fetchCalibration();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(fetchStatus, 3000);
};

// Control View Tabs
window.switchTab = function (name, btn) {
  ['control', 'schedule', 'calib'].forEach((t) => {
    document.getElementById(`tab-${t}`).classList.toggle('hidden', t !== name);
  });
  document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
};

function renderSwitches() {
  document.getElementById('switchList').innerHTML = switches.map((sw) => `
    <div class="switch-item">
      <div>
        <h2>${sw.name}</h2>
        <p class="switch-status">${sw.feedback}</p>
      </div>
      <button class="toggle-btn ${sw.state === 'ON' ? 'on' : 'off'}" onclick="toggleSwitch(${sw.id})">
        ${sw.state}
      </button>
    </div>
  `).join('');
}

function updateDropdowns() {
  ['schedSwitch', 'calibSwitch'].forEach((id) => {
    const sel = document.getElementById(id);
    const val = sel.value;
    Array.from(sel.options).forEach((o) => {
      const sw = switches.find((s) => String(s.id) === o.value);
      if (sw) o.textContent = `สวิตช์ ${sw.id} (${sw.name})`;
    });
    sel.value = val;
  });
}

async function fetchStatus() {
  if (!activeDeviceId) return;
  try {
    const res = await apiFetch(`/api/devices/${activeDeviceId}/status`);
    const data = await res.json();
    switches.forEach((sw) => {
      if (data[sw.id]) sw.state = data[sw.id];
      if (data.names && data.names[sw.id]) sw.name = data.names[sw.id];
    });
    updateDropdowns();
    document.getElementById('batteryText').textContent = `แบตเตอรี่ ${data.battery}%`;
    document.getElementById('connectionNote').textContent = data.mqttConnected
      ? 'สถานะ: เชื่อมต่อ Hardware (MQTT) แล้ว'
      : 'สถานะ: โหมดจำลอง (ยังไม่ได้ต่อ Hardware)';
    renderSwitches();
  } catch {}
}

window.toggleSwitch = async function (id) {
  const sw = switches.find((s) => s.id === id);
  const next = sw.state === 'ON' ? 'OFF' : 'ON';
  const res = await apiFetch(`/api/devices/${activeDeviceId}/switch/${id}`, {
    method: 'POST', body: JSON.stringify({ action: next })
  });
  const data = await res.json();
  if (res.ok) {
    sw.state = next;
    sw.feedback = `${next} (→ X:${data.target.x}, Y:${data.target.y})`;
    renderSwitches();
  }
};

// Schedules
async function fetchSchedules() {
  const res = await apiFetch(`/api/devices/${activeDeviceId}/schedules`);
  const list = await res.json();
  document.getElementById('scheduleList').innerHTML = list.length
    ? list.map((s) => {
        const sw = switches.find((x) => String(x.id) === String(s.switchId));
        return `<div class="row-item"><span><strong>${s.time}</strong> — ${sw ? sw.name : 'สวิตช์ ' + s.switchId} → <strong>${s.action}</strong></span><button class="btn-del" onclick="deleteSchedule('${s.id}')">ลบ</button></div>`;
      }).join('')
    : '<p class="footer-note">ยังไม่มีตารางเวลา</p>';
}

window.addSchedule = async function () {
  await apiFetch(`/api/devices/${activeDeviceId}/schedules`, {
    method: 'POST',
    body: JSON.stringify({
      switchId: document.getElementById('schedSwitch').value,
      action: document.getElementById('schedAction').value,
      time: document.getElementById('schedTime').value
    })
  });
  fetchSchedules();
};

window.deleteSchedule = async function (id) {
  await apiFetch(`/api/devices/${activeDeviceId}/schedules/${id}`, { method: 'DELETE' });
  fetchSchedules();
};

// Calibration
async function fetchCalibration() {
  const res = await apiFetch(`/api/devices/${activeDeviceId}/calibration`);
  const data = await res.json();
  calibData = data.calibration;
  loadCalibInputs();
}

window.loadCalibInputs = function () {
  const id = document.getElementById('calibSwitch').value;
  const c = calibData[id] || { name: `สวิตช์ ${id}`, x: 20, y: 40, offsetY: 10, z: 12, force: 60 };
  document.getElementById('calibName').value = c.name;
  document.getElementById('calibX').value = c.x;
  document.getElementById('calibY').value = c.y;
  document.getElementById('calibOffsetY').value = c.offsetY;
  document.getElementById('calibZ').value = c.z;
  document.getElementById('calibForce').value = c.force;
  document.getElementById('offsetPreview').textContent =
    `พิกัด — ON: (X:${c.x}, Y:${Math.min(80, c.y + c.offsetY)}) | OFF: (X:${c.x}, Y:${Math.max(0, c.y - c.offsetY)})`;
  document.getElementById('calibMsg').textContent = '';
};

window.saveCalibration = async function () {
  const id = document.getElementById('calibSwitch').value;
  const res = await apiFetch(`/api/devices/${activeDeviceId}/calibration/${id}`, {
    method: 'POST',
    body: JSON.stringify({
      name: document.getElementById('calibName').value.trim(),
      x: Number(document.getElementById('calibX').value),
      y: Number(document.getElementById('calibY').value),
      offsetY: Number(document.getElementById('calibOffsetY').value),
      z: Number(document.getElementById('calibZ').value),
      force: Number(document.getElementById('calibForce').value)
    })
  });
  const data = await res.json();
  if (res.ok) {
    calibData[id] = data.data;
    const sw = switches.find((s) => String(s.id) === String(id));
    if (sw) sw.name = data.data.name;
    updateDropdowns(); renderSwitches(); fetchSchedules(); loadCalibInputs();
    document.getElementById('calibMsg').textContent = 'บันทึกเรียบร้อย';
  }
};

// Activity Logs
window.openLogs = function () { showView('logs'); fetchLogs(); };
window.fetchLogs = async function () {
  const res = await apiFetch('/api/logs');
  const logs = await res.json();
  document.getElementById('logList').innerHTML = logs.length
    ? logs.map((l) => `
      <div class="log-item">
        <div class="log-top">
          <span class="log-user">👤 ${l.username}</span>
          <span>${l.time}</span>
        </div>
        <div class="log-detail"><strong>[${l.deviceName}]</strong> ${l.detail}</div>
      </div>
    `).join('')
    : '<p class="footer-note">ยังไม่มีประวัติการใช้งาน</p>';
};

// Admin: Users Management (พร้อมสรุปจำนวนทั้งหมด / Admin / Member)
window.openUsers = async function () {
  showView('users');
  document.getElementById('userMsg').textContent = '';
  const res = await apiFetch('/api/users');
  const users = await res.json();

  if (!res.ok) {
    document.getElementById('userList').innerHTML = `<p class="error">${users.error || 'โหลดรายชื่อไม่สำเร็จ'}</p>`;
    return;
  }

  const adminCount = users.filter((u) => u.role === 'admin').length;
  const memberCount = users.filter((u) => u.role === 'member').length;

  const summaryHtml = `
    <div style="display:flex; gap:8px; margin-bottom:12px; flex-wrap:wrap;">
      <span class="pill active">ทั้งหมด ${users.length} คน</span>
      <span class="pill" style="background:#fff1ec; color:var(--accent);">Admin ${adminCount}</span>
      <span class="pill">Member ${memberCount}</span>
    </div>
  `;

  const listHtml = users.map((u) => `
    <div class="row-item">
      <div>
        <strong>${u.displayName}</strong> <span class="role-tag ${u.role === 'admin' ? '' : 'member'}">${u.role}</span><br>
        <span style="font-size:0.76rem; color:var(--muted);">@${u.username}</span>
      </div>
      <div class="actions">
        <button class="btn-sub" onclick="resetUserPin('${u.username}')">รีเซ็ต PIN</button>
        ${u.username !== currentUser.username ? `<button class="btn-del" onclick="deleteUser('${u.username}')">ลบ</button>` : ''}
      </div>
    </div>
  `).join('');

  document.getElementById('userList').innerHTML = summaryHtml + listHtml;
};

window.addUser = async function () {
  const msg = document.getElementById('userMsg');
  const res = await apiFetch('/api/users', {
    method: 'POST',
    body: JSON.stringify({
      username: document.getElementById('newUser').value.trim(),
      displayName: document.getElementById('newDisplay').value.trim(),
      pin: document.getElementById('newPin').value.trim(),
      role: document.getElementById('newRole').value
    })
  });
  const data = await res.json();
  if (!res.ok) { msg.style.color = 'var(--danger)'; msg.textContent = data.error; return; }
  msg.style.color = 'var(--on)';
  msg.textContent = 'สร้างบัญชีเรียบร้อย';
  document.getElementById('newUser').value = '';
  document.getElementById('newDisplay').value = '';
  document.getElementById('newPin').value = '';
  openUsers();
};

window.resetUserPin = async function (username) {
  const pin = prompt(`กรอกรหัส PIN ใหม่ (ตัวเลข 4–6 หลัก) สำหรับ @${username}:`);
  if (!pin) return;
  const res = await apiFetch(`/api/users/${username}/pin`, { method: 'PUT', body: JSON.stringify({ pin }) });
  const data = await res.json();
  alert(res.ok ? `รีเซ็ต PIN ของ @${username} สำเร็จ` : data.error);
};

window.deleteUser = async function (username) {
  if (!confirm(`ต้องการลบบัญชี @${username} ใช่หรือไม่?`)) return;
  const res = await apiFetch(`/api/users/${username}`, { method: 'DELETE' });
  if (res.ok) openUsers();
};

// Change My PIN
window.openMyPin = function () {
  document.getElementById('myOldPin').value = '';
  document.getElementById('myNewPin').value = '';
  document.getElementById('myPinMsg').textContent = '';
  showView('mypin');
};

window.changeMyPin = async function () {
  const msg = document.getElementById('myPinMsg');
  const res = await apiFetch('/api/me/pin', {
    method: 'POST',
    body: JSON.stringify({
      oldPin: document.getElementById('myOldPin').value.trim(),
      newPin: document.getElementById('myNewPin').value.trim()
    })
  });
  const data = await res.json();
  if (!res.ok) { msg.style.color = 'var(--danger)'; msg.textContent = data.error; return; }
  msg.style.color = 'var(--on)';
  msg.textContent = 'เปลี่ยนรหัส PIN สำเร็จ';
  document.getElementById('myOldPin').value = '';
  document.getElementById('myNewPin').value = '';
};

// Auto-login ด้วย Refresh Token
(async () => {
  try {
    const res = await fetch('/api/refresh', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      accessToken = data.accessToken;
      currentUser = data.user;
      applyRoleUI();
      showView('menu');
    }
  } catch {}
})();