import http from 'http';
import path from 'path';
import crypto from 'crypto';
import { promises as fs } from 'fs';
import { WebSocketServer, WebSocket } from 'ws';
import { roomRepo } from './temp_db.js';
import { userRepo } from './accounts_db.js';

const PORT = 3000;
const SESSION_SECRET = process.env.SESSION_SECRET || 'justchat-local-secret-change-in-prod';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const AVATARS_DIR = path.join(process.cwd(), 'uploads', 'avatars');
const ROOM_UPLOADS_DIR = path.join(process.cwd(), 'uploads', 'rooms');

const MAX_AVATAR_BYTES = 512 * 1024; // 512 КБ на аватарку
const MAX_TOTAL_AVATARS_BYTES = 100 * 1024 * 1024; // 100 МБ на всі аватарки

const MAX_MESSAGE_LENGTH = 2000; // Макс. 2000 символів у повідомленні
const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024; // Макс. 10 МБ на фото/файл у чаті
const MAX_TOTAL_ROOM_FILES_BYTES = 500 * 1024 * 1024; // 500 МБ загалом на тимчасові файли кімнат

const RATE_LIMIT_MIN_INTERVAL_MS = 400; // Мінімум 400 мс між повідомленнями
const RATE_LIMIT_WINDOW_MS = 5000; // Вікно 5 секунд
const RATE_LIMIT_MAX_IN_WINDOW = 5; // Макс. 5 повідомлень за 5 секунд

const INLINE_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

await fs.mkdir(AVATARS_DIR, { recursive: true });
// При перезапуску сервера RAM-база порожня, тож очищаємо залишки старих кімнат
await fs.rm(ROOM_UPLOADS_DIR, { recursive: true, force: true });
await fs.mkdir(ROOM_UPLOADS_DIR, { recursive: true });

// Хешування паролів
function hashRoomPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function hashAccountPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyAccountPassword(password, storedHash) {
  const [salt, key] = String(storedHash || '').split(':');
  if (!salt || !key) return false;

  const keyBuffer = Buffer.from(key, 'hex');
  const derivedKey = crypto.scryptSync(password, salt, 64);
  if (keyBuffer.length !== derivedKey.length) return false;

  return crypto.timingSafeEqual(keyBuffer, derivedKey);
}

// Токени сесій
function createSessionToken(userId) {
  const payload = Buffer.from(
    JSON.stringify({ userId, exp: Date.now() + SESSION_TTL_MS })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.userId || !data.exp || data.exp < Date.now()) return null;
    return userRepo.getUserById(data.userId) || null;
  } catch {
    return null;
  }
}

function getAuthenticatedUserFromRequest(req) {
  const authHeader = req.headers.authorization || '';
  if (!authHeader.startsWith('Bearer ')) return null;
  return verifySessionToken(authHeader.slice(7).trim());
}

function sanitizeUser(user) {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    avatar_path: user.avatar_path
  };
}

// Контроль активних сесій та частоти повідомлень
const pendingLogins = new Map();
const userRateLimits = new Map(); // userId -> { lastSentAt: number, timestamps: number[] }

function checkRateLimit(userId) {
  const now = Date.now();
  let state = userRateLimits.get(userId);
  if (!state) {
    state = { lastSentAt: 0, timestamps: [] };
    userRateLimits.set(userId, state);
  }

  if (now - state.lastSentAt < RATE_LIMIT_MIN_INTERVAL_MS) {
    return false;
  }

  state.timestamps = state.timestamps.filter((t) => now - t < RATE_LIMIT_WINDOW_MS);
  if (state.timestamps.length >= RATE_LIMIT_MAX_IN_WINDOW) {
    return false;
  }

  state.lastSentAt = now;
  state.timestamps.push(now);
  return true;
}

function sendHttpJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req, maxBytes = 1e5) {
  return new Promise((resolve, reject) => {
    let body = '';
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      body += chunk;
      if (body.length > maxBytes) {
        aborted = true;
        req.destroy();
        reject(new Error('Занадто великий файл або запит'));
      }
    });

    req.on('end', () => {
      if (aborted) return;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Некоректний JSON'));
      }
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function readBinaryBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        req.destroy();
        reject(new Error(`Максимальний розмір файлу — ${Math.round(maxBytes / (1024 * 1024))} МБ`));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

async function getDirectorySize(dirPath) {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    let total = 0;
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        total += await getDirectorySize(fullPath);
      } else if (entry.isFile()) {
        const stat = await fs.stat(fullPath);
        total += stat.size;
      }
    }
    return total;
  } catch {
    return 0;
  }
}

// 1. HTTP-сервер
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const cleanUrl = parsedUrl.pathname;

  // Реєстрація
  if (req.method === 'POST' && cleanUrl === '/api/register') {
    try {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (username.length < 2 || username.length > 24) {
        return sendHttpJson(res, 400, { error: 'Нікнейм має містити від 2 до 24 символів' });
      }
      if (!email.endsWith('@proton.me') || email.length <= '@proton.me'.length) {
        return sendHttpJson(res, 400, { error: 'Потрібна пошта у форматі @proton.me' });
      }
      if (password.length < 6) {
        return sendHttpJson(res, 400, { error: 'Пароль має містити щонайменше 6 символів' });
      }

      const passwordHash = hashAccountPassword(password);
      userRepo.createUser(username, email, passwordHash);

      const createdUser = userRepo.getUserByEmail(email);
      pendingLogins.set(createdUser.id, Date.now() + 10_000);
      const token = createSessionToken(createdUser.id);
      return sendHttpJson(res, 201, { token, user: sanitizeUser(createdUser) });
    } catch (err) {
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' || String(err.message).includes('UNIQUE')) {
        const msg = String(err.message).includes('users.email')
          ? 'Користувач із такою поштою вже існує'
          : 'Цей нікнейм уже зайнятий';
        return sendHttpJson(res, 409, { error: msg });
      }
      return sendHttpJson(res, 400, { error: err.message || 'Помилка реєстрації' });
    }
  }

  // Вхід за нікнеймом
  if (req.method === 'POST' && cleanUrl === '/api/login') {
    try {
      const body = await readJsonBody(req);
      const username = String(body.username || '').trim();
      const password = String(body.password || '');

      if (!username || !password) {
        return sendHttpJson(res, 400, { error: 'Введи нікнейм та пароль' });
      }

      const user = userRepo.getUserByUsername(username);
      if (!user || !verifyAccountPassword(password, user.password_hash)) {
        return sendHttpJson(res, 401, { error: 'Невірний нікнейм або пароль' });
      }

      if (isAccountBusy(user.id)) {
        return sendHttpJson(res, 409, {
          error: 'Цей акаунт уже онлайн. Дочекайтеся виходу з активної сесії'
        });
      }

      pendingLogins.set(user.id, Date.now() + 10_000);
      const token = createSessionToken(user.id);
      return sendHttpJson(res, 200, { token, user: sanitizeUser(user) });
    } catch (err) {
      return sendHttpJson(res, 400, { error: err.message || 'Помилка входу' });
    }
  }

  // Завантаження аватарки
  if (req.method === 'POST' && cleanUrl === '/api/avatar') {
    const user = getAuthenticatedUserFromRequest(req);
    if (!user) {
      return sendHttpJson(res, 401, { error: 'Сесія недійсна. Увійди знову' });
    }

    try {
      const body = await readJsonBody(req, Math.ceil(MAX_AVATAR_BYTES * 1.45));
      const imageData = String(body.image || '');

      const match = imageData.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        return sendHttpJson(res, 400, { error: 'Підтримуються лише PNG, JPG або WebP' });
      }

      const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
      const buffer = Buffer.from(match[2], 'base64');

      if (buffer.length > MAX_AVATAR_BYTES) {
        return sendHttpJson(res, 400, { error: 'Максимальний розмір аватарки — 512 КБ' });
      }

      if (user.avatar_path && user.avatar_path.startsWith('/uploads/avatars/')) {
        const oldFile = path.join(AVATARS_DIR, path.basename(user.avatar_path));
        await fs.unlink(oldFile).catch(() => {});
      }

      const usedStorage = await getDirectorySize(AVATARS_DIR);
      if (usedStorage + buffer.length > MAX_TOTAL_AVATARS_BYTES) {
        return sendHttpJson(res, 507, { error: 'Сховище аватарок на сервері заповнене' });
      }

      const fileName = `user-${user.id}-${Date.now()}.${ext}`;
      await fs.writeFile(path.join(AVATARS_DIR, fileName), buffer);

      const publicUrl = `/uploads/avatars/${fileName}`;
      userRepo.updateAvatar(user.id, publicUrl);

      const updatedUser = userRepo.getUserById(user.id);
      return sendHttpJson(res, 200, { user: sanitizeUser(updatedUser) });
    } catch (err) {
      return sendHttpJson(res, 400, { error: err.message || 'Не вдалося зберегти аватарку' });
    }
  }

  // Завантаження фото або файлу в активну кімнату
  if (req.method === 'POST' && cleanUrl === '/api/upload') {
    const user = getAuthenticatedUserFromRequest(req);
    if (!user) {
      return sendHttpJson(res, 401, { error: 'Сесія недійсна. Увійди знову' });
    }

    const roomId = String(req.headers['x-room-id'] || '').trim();
    if (!roomId || !isUserInRoom(user.id, roomId) || !roomRepo.getRoom(roomId)) {
      return sendHttpJson(res, 403, { error: 'Ти не перебуваєш у цій кімнаті' });
    }

    if (!checkRateLimit(user.id)) {
      return sendHttpJson(res, 429, { error: 'Занадто швидко! Зачекай кілька секунд перед наступним файлом' });
    }

    let rawName = 'file';
    try {
      rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'file'));
    } catch {
      rawName = 'file';
    }
    const displayName = path.basename(rawName).slice(0, 120) || 'file';
    const ext = path.extname(displayName).toLowerCase().replace(/[^a-z0-9.]/g, '').slice(0, 12);
    const mimeHeader = String(req.headers['x-file-type'] || '').toLowerCase();

    try {
      const buffer = await readBinaryBody(req, MAX_CHAT_FILE_BYTES);
      if (buffer.length === 0) {
        return sendHttpJson(res, 400, { error: 'Порожній файл не можна надіслати' });
      }

      const usedRoomStorage = await getDirectorySize(ROOM_UPLOADS_DIR);
      if (usedRoomStorage + buffer.length > MAX_TOTAL_ROOM_FILES_BYTES) {
        return sendHttpJson(res, 507, { error: 'Тимчасове сховище файлів на сервері заповнене' });
      }

      const roomFolder = path.join(ROOM_UPLOADS_DIR, roomId);
      await fs.mkdir(roomFolder, { recursive: true });

      const storedFileName = `${crypto.randomBytes(8).toString('hex')}${ext}`;
      await fs.writeFile(path.join(roomFolder, storedFileName), buffer);

      const isInlineImage =
        INLINE_IMAGE_EXTS.has(ext) &&
        mimeHeader.startsWith('image/') &&
        !mimeHeader.includes('svg');

      const msgType = isInlineImage ? 'image' : 'file';
      const fileUrl = `/uploads/rooms/${roomId}/${storedFileName}?name=${encodeURIComponent(displayName)}`;

      roomRepo.addMessage(roomId, {
        sender: user.username,
        text: '',
        msgType,
        fileUrl,
        fileName: displayName,
        fileSize: buffer.length
      });

      broadcastToRoom(roomId, {
        type: 'message',
        msgType,
        sender: user.username,
        avatar: user.avatar_path,
        text: '',
        fileUrl,
        fileName: displayName,
        fileSize: buffer.length
      });

      return sendHttpJson(res, 200, { ok: true });
    } catch (err) {
      return sendHttpJson(res, 400, { error: err.message || 'Не вдалося завантажити файл' });
    }
  }

  // Роздача аватарок
  if (req.method === 'GET' && cleanUrl.startsWith('/uploads/avatars/')) {
    const requestedFile = path.basename(cleanUrl);
    const filePath = path.join(AVATARS_DIR, requestedFile);

    try {
      const data = await fs.readFile(filePath);
      let contentType = 'application/octet-stream';
      if (filePath.endsWith('.png')) contentType = 'image/png';
      if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg')) contentType = 'image/jpeg';
      if (filePath.endsWith('.webp')) contentType = 'image/webp';

      res.writeHead(200, {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'public, max-age=86400'
      });
      res.end(data);
      return;
    } catch {
      res.writeHead(404);
      res.end('Avatar not found');
      return;
    }
  }

  // Роздача тимчасових фото та файлів кімнат
  if (req.method === 'GET' && cleanUrl.startsWith('/uploads/rooms/')) {
    const parts = cleanUrl.split('/').filter(Boolean); // ['uploads', 'rooms', roomId, fileName]
    if (parts.length !== 4) {
      res.writeHead(400);
      res.end('Bad request');
      return;
    }

    const roomId = parts[2];
    const fileName = path.basename(parts[3]);
    if (!/^room-[a-f0-9]+$/.test(roomId)) {
      res.writeHead(403);
      res.end('Access denied');
      return;
    }

    const filePath = path.join(ROOM_UPLOADS_DIR, roomId, fileName);
    try {
      const data = await fs.readFile(filePath);
      const ext = path.extname(fileName).toLowerCase();

      if (INLINE_IMAGE_EXTS.has(ext)) {
        let contentType = 'image/jpeg';
        if (ext === '.png') contentType = 'image/png';
        if (ext === '.webp') contentType = 'image/webp';
        if (ext === '.gif') contentType = 'image/gif';

        res.writeHead(200, {
          'Content-Type': contentType,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=3600'
        });
        res.end(data);
        return;
      }

      const downloadName = parsedUrl.searchParams.get('name') || fileName;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="file"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(data);
      return;
    } catch {
      res.writeHead(404);
      res.end('File not found');
      return;
    }
  }

  // Роздача статики клієнта
  const clientDir = path.join(process.cwd(), 'src', 'client');
  let filePath = path.join(clientDir, cleanUrl === '/' ? 'index.html' : cleanUrl);

  if (!filePath.startsWith(clientDir)) {
    res.writeHead(403);
    res.end('Access denied');
    return;
  }

  try {
    const stats = await fs.stat(filePath);
    if (stats.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
    }

    const data = await fs.readFile(filePath);

    let contentType = 'text/html; charset=utf-8';
    if (filePath.endsWith('.css')) contentType = 'text/css; charset=utf-8';
    if (filePath.endsWith('.js')) contentType = 'application/javascript; charset=utf-8';

    res.writeHead(200, { 'Content-Type': contentType });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
  }
});

// 2. WebSocket-сервер
const wss = new WebSocketServer({ server });
const roomBans = new Map(); // roomId -> Set<userId>

function isUserOnline(userId) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.user?.id === userId) {
      return true;
    }
  }
  return false;
}

function isUserInRoom(userId, roomId) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.user?.id === userId && client.roomId === roomId) {
      return true;
    }
  }
  return false;
}

function isAccountBusy(userId) {
  if (isUserOnline(userId)) return true;

  const lockUntil = pendingLogins.get(userId);
  if (lockUntil && lockUntil > Date.now()) {
    return true;
  }

  pendingLogins.delete(userId);
  return false;
}

function sendJson(ws, payload) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function getRoomUsersCount(roomId) {
  let count = 0;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.roomId === roomId) {
      count++;
    }
  }
  return count;
}

function getRoomParticipants(roomId) {
  const users = [];
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.roomId === roomId && client.user) {
      users.push({
        id: client.user.id,
        username: client.user.username,
        avatar: client.user.avatar_path
      });
    }
  }
  return users;
}

function broadcastRoomParticipants(roomId) {
  broadcastToRoom(roomId, {
    type: 'room_users',
    users: getRoomParticipants(roomId)
  });
}

function broadcastRoomsList() {
  const rooms = roomRepo.getAllRooms().map((room) => ({
    ...room,
    usersCount: getRoomUsersCount(room.id)
  }));

  for (const client of wss.clients) {
    sendJson(client, { type: 'rooms_list', rooms });
  }
}

function broadcastToRoom(roomId, payload) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.roomId === roomId) {
      sendJson(client, payload);
    }
  }
}

function destroyRoomCompletely(roomId, reasonText) {
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && client.roomId === roomId) {
      client.roomId = null;
      sendJson(client, { type: 'room_destroyed', text: reasonText });
    }
  }

  roomRepo.deleteRoom(roomId);
  roomBans.delete(roomId);
  fs.rm(path.join(ROOM_UPLOADS_DIR, roomId), { recursive: true, force: true }).catch(() => {});
  broadcastRoomsList();
  console.log(`🚨 Кімната ${roomId} екстрено знищена адміном`);
}

function leaveCurrentRoom(ws) {
  const prevRoomId = ws.roomId;
  const username = ws.user?.username;
  if (!prevRoomId) return;

  ws.roomId = null;
  const remainingUsers = getRoomUsersCount(prevRoomId);

  if (remainingUsers === 0) {
    roomRepo.deleteRoom(prevRoomId);
    roomBans.delete(prevRoomId);
    fs.rm(path.join(ROOM_UPLOADS_DIR, prevRoomId), { recursive: true, force: true }).catch(() => {});
    console.log(`🗑️ Кімната ${prevRoomId} та її файли видалені з RAM/диску (0 учасників)`);
  } else {
    if (username) {
      broadcastToRoom(prevRoomId, {
        type: 'system',
        text: `${username} вийшов із кімнати`
      });
    }
    broadcastRoomParticipants(prevRoomId);
  }

  broadcastRoomsList();
}

wss.on('connection', (ws, req) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const token = parsedUrl.searchParams.get('token');
  const authenticatedUser = verifySessionToken(token);

  if (!authenticatedUser) {
    ws.close(4001, 'Unauthorized');
    return;
  }

  if (isUserOnline(authenticatedUser.id)) {
    ws.close(4002, 'Already online');
    return;
  }

  pendingLogins.delete(authenticatedUser.id);

  ws.isAlive = true;
  ws.roomId = null;
  ws.user = sanitizeUser(authenticatedUser);

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  const initialRooms = roomRepo.getAllRooms().map((room) => ({
    ...room,
    usersCount: getRoomUsersCount(room.id)
  }));
  sendJson(ws, { type: 'rooms_list', rooms: initialRooms });

  ws.on('message', (raw) => {
    let data;
    try {
      data = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (data.type === 'refresh_profile') {
      const freshUser = userRepo.getUserById(ws.user.id);
      if (freshUser) {
        ws.user = sanitizeUser(freshUser);
        if (ws.roomId) broadcastRoomParticipants(ws.roomId);
      }
      return;
    }

    if (data.type === 'create_room') {
      const name = String(data.name || '').trim().slice(0, 48);
      if (!name) return;

      const id = `room-${crypto.randomBytes(4).toString('hex')}`;
      const passwordHash = data.password ? hashRoomPassword(String(data.password)) : null;

      roomRepo.createRoom(id, name, ws.user.id, passwordHash);
      broadcastRoomsList();
      return;
    }

    if (data.type === 'join_room') {
      const room = roomRepo.getRoom(data.roomId);
      if (!room) {
        sendJson(ws, { type: 'error', scope: 'rooms', text: 'Кімнату не знайдено або її вже видалено' });
        broadcastRoomsList();
        return;
      }

      if (roomBans.get(room.id)?.has(ws.user.id)) {
        sendJson(ws, { type: 'error', scope: 'rooms', text: 'Адмін вигнав тебе з цієї кімнати' });
        return;
      }

      if (room.password_hash) {
        const enteredHash = data.password ? hashRoomPassword(String(data.password)) : '';
        if (enteredHash !== room.password_hash) {
          sendJson(ws, { type: 'error', scope: 'rooms', text: 'Невірний пароль кімнати' });
          return;
        }
      }

      leaveCurrentRoom(ws);

      ws.roomId = room.id;

      const history = roomRepo.getMessages(room.id).map((m) => ({
        sender: m.sender,
        text: m.text,
        msgType: m.msg_type,
        fileUrl: m.file_url,
        fileName: m.file_name,
        fileSize: m.file_size,
        created_at: m.created_at,
        avatar: userRepo.getUserByUsername(m.sender)?.avatar_path || null
      }));

      sendJson(ws, {
        type: 'joined_room',
        room: {
          id: room.id,
          name: room.name,
          isAdmin: room.creator_id === ws.user.id
        },
        history
      });

      broadcastToRoom(room.id, {
        type: 'system',
        text: `${ws.user.username} приєднався до кімнати`
      });

      broadcastRoomParticipants(room.id);
      broadcastRoomsList();
      return;
    }

    // Адмін виганяє користувача з кімнати
    if (data.type === 'kick_user') {
      if (!ws.roomId || !ws.user) return;
      const room = roomRepo.getRoom(ws.roomId);
      if (!room || room.creator_id !== ws.user.id) return;

      const targetUserId = Number(data.targetUserId);
      if (!targetUserId || targetUserId === ws.user.id) return;

      let bannedSet = roomBans.get(room.id);
      if (!bannedSet) {
        bannedSet = new Set();
        roomBans.set(room.id, bannedSet);
      }
      bannedSet.add(targetUserId);

      let kickedUsername = null;
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN && client.roomId === room.id && client.user?.id === targetUserId) {
          kickedUsername = client.user.username;
          client.roomId = null;
          sendJson(client, {
            type: 'kicked',
            text: `Адмін вигнав тебе з кімнати "${room.name}"`
          });
        }
      }

      if (kickedUsername) {
        broadcastToRoom(room.id, {
          type: 'system',
          text: `${kickedUsername} був вигнаний адміном`
        });
      }

      broadcastRoomParticipants(room.id);
      broadcastRoomsList();
      return;
    }

    // Екстрене видалення кімнати адміном
    if (data.type === 'destroy_room') {
      if (!ws.roomId || !ws.user) return;
      const room = roomRepo.getRoom(ws.roomId);
      if (!room || room.creator_id !== ws.user.id) return;

      destroyRoomCompletely(room.id, `Адмін екстрено видалив кімнату "${room.name}"`);
      return;
    }

    if (data.type === 'message') {
      if (!ws.roomId || !ws.user) return;

      const text = String(data.text || '').trim();
      if (!text) return;

      if (text.length > MAX_MESSAGE_LENGTH) {
        sendJson(ws, {
          type: 'error',
          scope: 'chat',
          text: `Повідомлення занадто довге (максимум ${MAX_MESSAGE_LENGTH} символів)`
        });
        return;
      }

      if (!checkRateLimit(ws.user.id)) {
        sendJson(ws, {
          type: 'error',
          scope: 'chat',
          text: 'Занадто швидко! Зачекай трохи перед наступним повідомленням'
        });
        return;
      }

      roomRepo.addMessage(ws.roomId, {
        sender: ws.user.username,
        text,
        msgType: 'text'
      });

      broadcastToRoom(ws.roomId, {
        type: 'message',
        msgType: 'text',
        sender: ws.user.username,
        avatar: ws.user.avatar_path,
        text
      });
      return;
    }

    if (data.type === 'leave_room') {
      leaveCurrentRoom(ws);
    }
  });

  ws.on('close', () => {
    if (ws.user?.id) {
      pendingLogins.delete(ws.user.id);
      userRateLimits.delete(ws.user.id);
    }
    leaveCurrentRoom(ws);
  });
});

const heartbeatInterval = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, 15_000);

wss.on('close', () => {
  clearInterval(heartbeatInterval);
});

server.listen(PORT, () => {
  console.log(`🚀 Сервер запущено: http://localhost:${PORT}`);
});