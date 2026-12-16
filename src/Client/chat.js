const rawSession = sessionStorage.getItem('justchat_session');
if (!rawSession) {
  window.location.href = '/auth.html';
}

const session = JSON.parse(rawSession);
if (!session?.token || !session?.user) {
  sessionStorage.removeItem('justchat_session');
  window.location.href = '/auth.html';
}

let currentUser = session.user;

const avatarBtn = document.getElementById('avatar-btn');
const avatarInput = document.getElementById('avatar-input');
const currentUserLabel = document.getElementById('current-user-label');
const logoutBtn = document.getElementById('logout-btn');

const roomsScreen = document.getElementById('rooms-screen');
const chatScreen = document.getElementById('chat-screen');

const toggleCreateRoomBtn = document.getElementById('toggle-create-room-btn');
const createRoomForm = document.getElementById('create-room-form');
const cancelCreateRoomBtn = document.getElementById('cancel-create-room-btn');
const newRoomNameInput = document.getElementById('new-room-name');
const newRoomPrivateCheckbox = document.getElementById('new-room-private');
const newRoomPasswordWrap = document.getElementById('new-room-password-wrap');
const newRoomPasswordInput = document.getElementById('new-room-password');
const roomsListEl = document.getElementById('rooms-list');
const roomsError = document.getElementById('rooms-error');

const roomPasswordModal = document.getElementById('room-password-modal');
const modalRoomTitle = document.getElementById('modal-room-title');
const roomPasswordForm = document.getElementById('room-password-form');
const joinRoomPasswordInput = document.getElementById('join-room-password');
const cancelRoomPasswordBtn = document.getElementById('cancel-room-password-btn');

const currentRoomTitle = document.getElementById('current-room-title');
const statusBadge = document.getElementById('status-badge');
const leaveRoomBtn = document.getElementById('leave-room-btn');
const messagesBox = document.getElementById('messages-box');
const messageForm = document.getElementById('message-form');
const messageInput = document.getElementById('message-input');
const attachFileBtn = document.getElementById('attach-file-btn');
const chatFileInput = document.getElementById('chat-file-input');
const chatError = document.getElementById('chat-error');

const adminBadge = document.getElementById('admin-badge');
const destroyRoomBtn = document.getElementById('destroy-room-btn');
const roomParticipantsEl = document.getElementById('room-participants');

const MAX_MESSAGE_LENGTH = 500;
const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024; // 10 МБ

function renderAvatarContent(container, username, avatarUrl) {
  container.innerHTML = '';
  if (avatarUrl) {
    const img = document.createElement('img');
    img.src = avatarUrl;
    img.alt = username;
    container.appendChild(img);
  } else {
    container.textContent = (username || '?')[0].toUpperCase();
  }
}

function updateProfileUI() {
  currentUserLabel.textContent = `@${currentUser.username}`;
  renderAvatarContent(avatarBtn, currentUser.username, currentUser.avatar_path);
}

updateProfileUI();

let rooms = [];
let pendingRoom = null;
let activeRoom = null;
let isRoomAdmin = false;
let errorClearTimer = null;

function showChatError(text) {
  chatError.textContent = text;
  clearTimeout(errorClearTimer);
  if (text) {
    errorClearTimer = setTimeout(() => {
      chatError.textContent = '';
    }, 4000);
  }
}

function formatFileSize(bytes) {
  if (!bytes || bytes < 1024) return `${bytes || 0} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} МБ`;
}

// WebSocket
const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
const ws = new WebSocket(`${protocol}//${window.location.host}?token=${encodeURIComponent(session.token)}`);

ws.addEventListener('open', () => {
  statusBadge.textContent = 'Онлайн';
});

ws.addEventListener('close', (event) => {
  if (event.code === 4001) {
    sessionStorage.removeItem('justchat_session');
    window.location.href = '/auth.html';
    return;
  }
  if (event.code === 4002) {
    sessionStorage.removeItem('justchat_session');
    window.location.href = '/auth.html?reason=already_online';
    return;
  }
  statusBadge.textContent = 'Відключено';
  if (activeRoom) {
    addSystemMessage("З'єднання з сервером втрачено");
  }
});

ws.addEventListener('message', (event) => {
  let data;
  try {
    data = JSON.parse(event.data);
  } catch {
    return;
  }

  if (data.type === 'rooms_list') {
    rooms = data.rooms || [];
    renderRooms();
    return;
  }

  if (data.type === 'joined_room') {
    activeRoom = data.room;
    isRoomAdmin = Boolean(data.room.isAdmin);
    pendingRoom = null;
    roomsError.textContent = '';
    showChatError('');
    roomPasswordModal.classList.add('hidden');

    adminBadge.classList.toggle('hidden', !isRoomAdmin);
    destroyRoomBtn.classList.toggle('hidden', !isRoomAdmin);

    roomsScreen.classList.add('hidden');
    chatScreen.classList.remove('hidden');
    currentRoomTitle.textContent = data.room.name;
    messagesBox.innerHTML = '';
    roomParticipantsEl.innerHTML = '';

    if (Array.isArray(data.history)) {
      data.history.forEach((m) => addChatMessage(m));
    }

    messageInput.focus();
    return;
  }

  if (data.type === 'room_users') {
    renderParticipants(data.users || []);
    return;
  }

  if (data.type === 'kicked' || data.type === 'room_destroyed') {
    activeRoom = null;
    isRoomAdmin = false;
    showChatError('');
    chatScreen.classList.add('hidden');
    roomsScreen.classList.remove('hidden');
    roomsError.textContent = data.text || 'Тебе видалено з кімнати';
    return;
  }


  if (data.type === 'message') {
    addChatMessage(data);
    return;
  }

  if (data.type === 'system') {
    addSystemMessage(data.text);
    return;
  }

  if (data.type === 'error') {
    if (data.scope === 'chat' && activeRoom) {
      showChatError(data.text || 'Помилка відправки');
    } else {
      roomsError.textContent = data.text || 'Сталася помилка';
    }
  }
});

// Аватарка профілю
const MAX_RAW_FILE_BYTES = 10 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 512 * 1024;

function compressAvatarToWebP(file, size = 256, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');

      const minSide = Math.min(img.width, img.height);
      const sx = (img.width - minSide) / 2;
      const sy = (img.height - minSide) / 2;

      ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
      resolve(canvas.toDataURL('image/webp', quality));
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Не вдалося обробити зображення'));
    };

    img.src = objectUrl;
  });
}

avatarBtn.addEventListener('click', () => {
  avatarInput.click();
});

avatarInput.addEventListener('change', async () => {
  const file = avatarInput.files?.[0];
  if (!file) return;

  if (file.size > MAX_RAW_FILE_BYTES) {
    roomsError.textContent = 'Вихідний файл занадто великий (максимум 10 МБ)';
    avatarInput.value = '';
    return;
  }

  try {
    const compressedDataUrl = await compressAvatarToWebP(file, 256, 0.85);
    const approxBytes = Math.ceil((compressedDataUrl.length * 3) / 4);

    if (approxBytes > MAX_UPLOAD_BYTES) {
      roomsError.textContent = 'Навіть після стиснення файл перевищує 512 КБ';
      return;
    }

    const res = await fetch('/api/avatar', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`
      },
      body: JSON.stringify({ image: compressedDataUrl })
    });

    const data = await res.json();
    if (!res.ok) {
      roomsError.textContent = data.error || 'Помилка завантаження аватарки';
      return;
    }

    currentUser = data.user;
    session.user = data.user;
    sessionStorage.setItem('justchat_session', JSON.stringify(session));
    updateProfileUI();
    roomsError.textContent = '';

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'refresh_profile' }));
    }
  } catch (err) {
    roomsError.textContent = err.message || 'Не вдалося завантажити аватарку';
  } finally {
    avatarInput.value = '';
  }
});

logoutBtn.addEventListener('click', () => {
  ws.close();
  sessionStorage.removeItem('justchat_session');
  window.location.href = '/auth.html';
});

// Кімнати
toggleCreateRoomBtn.addEventListener('click', () => {
  createRoomForm.classList.toggle('hidden');
  newRoomNameInput.focus();
});

cancelCreateRoomBtn.addEventListener('click', () => {
  createRoomForm.classList.add('hidden');
  createRoomForm.reset();
  newRoomPasswordWrap.classList.add('hidden');
});

newRoomPrivateCheckbox.addEventListener('change', () => {
  newRoomPasswordWrap.classList.toggle('hidden', !newRoomPrivateCheckbox.checked);
});

createRoomForm.addEventListener('submit', (e) => {
  e.preventDefault();
  roomsError.textContent = '';

  const name = newRoomNameInput.value.trim();
  const isPrivate = newRoomPrivateCheckbox.checked;
  const password = newRoomPasswordInput.value;

  if (!name) return;
  if (isPrivate && !password) {
    roomsError.textContent = 'Вкажи пароль для приватної кімнати';
    return;
  }

  if (ws.readyState !== WebSocket.OPEN) {
    roomsError.textContent = 'Немає з’єднання з сервером';
    return;
  }

  ws.send(
    JSON.stringify({
      type: 'create_room',
      name,
      password: isPrivate ? password : null
    })
  );

  createRoomForm.reset();
  newRoomPasswordWrap.classList.add('hidden');
  createRoomForm.classList.add('hidden');
});

function renderRooms() {
  roomsListEl.innerHTML = '';

  if (rooms.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'msg-system';
    empty.textContent = 'Активних кімнат поки немає. Створи першу!';
    roomsListEl.appendChild(empty);
    return;
  }

  rooms.forEach((room) => {
    const item = document.createElement('div');
    item.className = 'room-item';

    const title = document.createElement('span');
    title.textContent = `${room.name} (${room.usersCount || 0})`;

    const badge = document.createElement('span');
    badge.className = `room-badge ${room.hasPassword ? 'locked' : ''}`;
    badge.textContent = room.hasPassword ? '🔒 Пароль' : 'Відкрита';

    item.append(title, badge);
    item.addEventListener('click', () => onRoomClick(room));
    roomsListEl.appendChild(item);
  });
}

function onRoomClick(room) {
  roomsError.textContent = '';
  if (room.hasPassword) {
    pendingRoom = room;
    modalRoomTitle.textContent = `Пароль для кімнати "${room.name}"`;
    joinRoomPasswordInput.value = '';
    roomPasswordModal.classList.remove('hidden');
    joinRoomPasswordInput.focus();
  } else {
    requestJoinRoom(room.id, null);
  }
}

cancelRoomPasswordBtn.addEventListener('click', () => {
  pendingRoom = null;
  roomPasswordModal.classList.add('hidden');
});

roomPasswordForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!pendingRoom) return;
  requestJoinRoom(pendingRoom.id, joinRoomPasswordInput.value);
});

function requestJoinRoom(roomId, password) {
  if (ws.readyState !== WebSocket.OPEN) {
    roomsError.textContent = 'Немає з’єднання з сервером';
    return;
  }

  ws.send(
    JSON.stringify({
      type: 'join_room',
      roomId,
      password
    })
  );
}

function renderParticipants(users) {
  roomParticipantsEl.innerHTML = '';

  users.forEach((u) => {
    const chip = document.createElement('div');
    chip.className = 'participant-chip';

    const nameSpan = document.createElement('span');
    nameSpan.textContent = u.id === currentUser.id ? `@${u.username} (ви)` : `@${u.username}`;
    chip.appendChild(nameSpan);

    if (isRoomAdmin && u.id !== currentUser.id) {
      const kickBtn = document.createElement('button');
      kickBtn.type = 'button';
      kickBtn.className = 'kick-btn';
      kickBtn.textContent = 'Вигнати';
      kickBtn.addEventListener('click', () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'kick_user', targetUserId: u.id }));
        }
      });
      chip.appendChild(kickBtn);
    }

    roomParticipantsEl.appendChild(chip);
  });
}

destroyRoomBtn.addEventListener('click', () => {
  if (!isRoomAdmin || !activeRoom) return;
  if (!confirm('Екстрено видалити кімнату, всю історію та файли для всіх учасників?')) {
    return;
  }
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'destroy_room' }));
  }
});

// Відображення повідомлень (текст / фото / файл)
function addSystemMessage(text) {
  const el = document.createElement('div');
  el.className = 'msg-system';
  el.textContent = text;
  messagesBox.appendChild(el);
  messagesBox.scrollTop = messagesBox.scrollHeight;
}

function addChatMessage(msg) {
  const el = document.createElement('div');
  el.className = 'msg';

  const avatarEl = document.createElement('div');
  avatarEl.className = 'msg-avatar';
  renderAvatarContent(avatarEl, msg.sender, msg.avatar || null);

  const contentEl = document.createElement('div');
  contentEl.className = 'msg-content';

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  meta.textContent = `${msg.sender} • ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

  contentEl.appendChild(meta);

  if (msg.msgType === 'image' && msg.fileUrl) {
    const img = document.createElement('img');
    img.className = 'msg-image';
    img.src = msg.fileUrl;
    img.alt = msg.fileName || 'Зображення';
    img.loading = 'lazy';
    img.addEventListener('load', () => {
      messagesBox.scrollTop = messagesBox.scrollHeight;
    });
    img.addEventListener('click', () => {
      window.open(msg.fileUrl, '_blank', 'noopener');
    });
    contentEl.appendChild(img);
  } else if (msg.msgType === 'file' && msg.fileUrl) {
    const link = document.createElement('a');
    link.className = 'msg-file';
    link.href = msg.fileUrl;
    link.download = msg.fileName || 'file';

    const icon = document.createElement('span');
    icon.textContent = '📄';

    const info = document.createElement('div');
    info.className = 'msg-file-info';

    const nameEl = document.createElement('span');
    nameEl.className = 'msg-file-name';
    nameEl.textContent = msg.fileName || 'Файл';

    const sizeEl = document.createElement('span');
    sizeEl.className = 'msg-file-size';
    sizeEl.textContent = formatFileSize(msg.fileSize);

    info.append(nameEl, sizeEl);
    link.append(icon, info);
    contentEl.appendChild(link);
  } else {
    const body = document.createElement('div');
    body.textContent = msg.text || '';
    contentEl.appendChild(body);
  }

  el.append(avatarEl, contentEl);
  messagesBox.appendChild(el);
  messagesBox.scrollTop = messagesBox.scrollHeight;
}

// Відправка текстового повідомлення
messageForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = messageInput.value.trim();
  if (!text || ws.readyState !== WebSocket.OPEN || !activeRoom) return;

  if (text.length > MAX_MESSAGE_LENGTH) {
    showChatError(`Повідомлення занадто довге (макс. ${MAX_MESSAGE_LENGTH} символів)`);
    return;
  }

  ws.send(
    JSON.stringify({
      type: 'message',
      text
    })
  );

  messageInput.value = '';
  messageInput.focus();
});

// Завантаження фото або файлу в чат
async function uploadChatFile(file) {
  if (!file || !activeRoom) return;

  if (file.size > MAX_CHAT_FILE_BYTES) {
    showChatError('Максимальний розмір файлу — 10 МБ');
    return;
  }

  attachFileBtn.disabled = true;
  showChatError('');

  try {
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.token}`,
        'Content-Type': 'application/octet-stream',
        'X-Room-Id': activeRoom.id,
        'X-File-Name': encodeURIComponent(file.name || 'file'),
        'X-File-Type': file.type || 'application/octet-stream'
      },
      body: file
    });

    const data = await res.json();
    if (!res.ok) {
      showChatError(data.error || 'Не вдалося надіслати файл');
    }
  } catch {
    showChatError('Помилка з’єднання при відправці файлу');
  } finally {
    attachFileBtn.disabled = false;
  }
}

attachFileBtn.addEventListener('click', () => {
  chatFileInput.click();
});

chatFileInput.addEventListener('change', async () => {
  const file = chatFileInput.files?.[0];
  chatFileInput.value = '';
  if (file) await uploadChatFile(file);
});

// Перетягування файлів (Drag & Drop) у вікно чату
messagesBox.addEventListener('dragover', (e) => {
  e.preventDefault();
  messagesBox.classList.add('drag-over');
});

messagesBox.addEventListener('dragleave', () => {
  messagesBox.classList.remove('drag-over');
});

messagesBox.addEventListener('drop', async (e) => {
  e.preventDefault();
  messagesBox.classList.remove('drag-over');
  const file = e.dataTransfer?.files?.[0];
  if (file) await uploadChatFile(file);
});

// Вставка скріншотів із буфера обміну (Ctrl+V)
messageInput.addEventListener('paste', async (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;

  for (const item of items) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file) {
        e.preventDefault();
        await uploadChatFile(file);
        break;
      }
    }
  }
});

leaveRoomBtn.addEventListener('click', () => {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'leave_room' }));
  }
  activeRoom = null;
  showChatError('');
  chatScreen.classList.add('hidden');
  roomsScreen.classList.remove('hidden');
});