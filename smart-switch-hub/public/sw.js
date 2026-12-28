const CACHE_NAME = 'smart-switch-v1';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/app.js',
  '/manifest.json'
];

// ติดตั้งและแคชไฟล์หน้าเว็บหลัก
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS_TO_CACHE))
  );
  self.skipWaiting();
});

// ลบแคชเวอร์ชันเก่าเมื่อมีการอัปเดต
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

// จัดการคำขอ: API ให้วิ่งเข้า Network เสมอ / ไฟล์หน้าเว็บใช้ Network First แล้ว Fallback แคช
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // ห้ามแคชคำสั่ง API หรือ Request ที่ไม่ใช่ GET
  if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const clone = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});