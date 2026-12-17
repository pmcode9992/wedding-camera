import { events } from './events.js';

const $ = id => document.getElementById(id);
for (const [id, name] of events) $('day').add(new Option(name, id));
const jobs = new Set();
const owner = document.querySelector('meta[name="queue-owner"]').content;
let guest;
let running = false;
let db;

function save(store, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readwrite');
    if (value === null) tx.objectStore(store).delete(key);
    else tx.objectStore(store).put(value, key);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}

function load(store, key) {
  return new Promise((resolve, reject) => {
    const table = db.transaction(store).objectStore(store);
    const request = key ? table.get(key) : table.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function enter(name) {
  guest = name;
  $('guest').textContent = `Hi, ${name}`;
  $('welcome').hidden = true;
  $('camera').hidden = false;
  navigator.storage?.persist?.().catch(error => console.warn('Device storage protection unavailable', error.message));
}

$('welcome').onsubmit = event => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (name) enter(name);
  else $('name').focus();
};
$('change').onclick = () => {
  $('camera').hidden = true;
  $('welcome').hidden = false;
  $('name').focus();
};
const venue = document.querySelector('main').dataset;
if (venue.name) {
  $('name').value = decodeURIComponent(venue.name);
  $('day').value = venue.day;
  enter($('name').value);
}

function cameraHelp() {
  $('help').textContent = 'Confirm in the camera to upload automatically. No camera? Open this link in Safari on iPhone or Chrome on Android. Allow camera and microphone access in Settings. Some browsers only show a file picker.';
}

for (const [kind, button] of [['image', 'photo'], ['video', 'record']]) {
  const input = $(kind);
  if (!('capture' in input)) cameraHelp();
  $(button).onclick = () => input.click();
  input.oncancel = cameraHelp;
  input.onchange = () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return cameraHelp();
    addFile(file, kind, true);
  };
}

function addFile(file, kind, capture) {
  enqueue({ id: crypto.randomUUID(), guest, day: Number($('day').value), kind,
    mime: file.type, size: file.size, file, owner, capture });
}

$('choose').onclick = () => $('gallery').click();
$('gallery').onchange = () => {
  for (const file of $('gallery').files) {
    const video = file.type.startsWith('video/') || (!file.type && /\.(mp4|mov|m4v|webm|3gp|3g2|avi)$/i.test(file.name));
    addFile(file, video ? 'video' : 'image', false);
  }
  $('gallery').value = '';
};

async function api(path, body) {
  const response = await fetch(`/api/${path}`, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: AbortSignal.timeout(45000),
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Reconnect or sign in again to continue.');
  }
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status });
  return data;
}

function showQuota(quota) {
  if (!quota) return;
  const remaining = quota.limit - quota.used;
  $('quota').textContent = `${Math.floor(remaining / 1e6)} MB remaining of ${quota.limit / 1e9} GB, including pending uploads.` +
    (quota.pending ? ' Extra space requested. Check back and retry after approval.' : '');
  $('request').hidden = quota.pending || remaining >= 100e6;
  $('check').hidden = !quota.pending;
}

$('check').onclick = () => refresh();
$('request').onclick = async () => {
  $('request').disabled = true;
  try {
    showQuota(await api('request-space', {}));
  } catch (error) {
    $('notice').textContent = error.message;
  } finally {
    $('request').disabled = false;
  }
};

async function refresh() {
  try {
    const { reason, image, video, quota, day } = await api('status');
    if (day && String(day) !== venue.day) {
      venue.day = String(day);
      $('day').value = day;
    }
    showQuota(quota);
    $('limits').textContent = image ? `Limits: ${image / 1e6} MB per photo, ${video / 1e6} MB per video.` : '';
    $('notice').textContent = reason;
    $('photo').disabled = $('record').disabled = $('choose').disabled = Boolean(reason);
  } catch {
    $('notice').textContent = 'Album unavailable. Save captures to your device and reconnect or sign in again.';
  }
}

function put(url, blob, progress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.timeout = 600000;
    xhr.upload.onprogress = event => progress(event.loaded);
    xhr.onerror = xhr.ontimeout = xhr.onabort = () => reject(new Error('Transfer interrupted.'));
    xhr.onload = () => {
      const tag = xhr.getResponseHeader('ETag');
      if (xhr.status >= 200 && xhr.status < 300 && tag) resolve(tag.replaceAll('"', ''));
      else reject(new Error(`Storage did not acknowledge the part (${xhr.status}).`));
    };
    xhr.send(blob);
  });
}

async function retry(action) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await action();
    } catch (error) {
      if (attempt >= 3 || (error.status && error.status < 500 && error.status !== 429)) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

async function transfer(job) {
  const { data: { file, id, guest, day, size, mime, kind }, progress, label } = job;
  label.textContent = 'Uploading';
  const start = await retry(() => api('start', { id, guest, day, size, mime, kind }));
  if (start.state === 'completed') return;
  if (job.checkpoint?.upload !== start.upload) job.checkpoint = { upload: start.upload, tags: [] };
  const { tags } = job.checkpoint;
  for (let offset = tags.length * start.part; offset < size; offset += start.part) {
    const blob = file.slice(offset, offset + start.part);
    const tag = await retry(async () => {
      const { url } = await api('part', { id, number: tags.length + 1 });
      return put(url, blob, loaded => {
        progress.value = offset + loaded;
        label.textContent = `Uploading ${Math.floor(100 * progress.value / size)}%`;
      });
    });
    tags.push(tag);
    await job.saving;
    if (job.saved) {
      try {
        await save('parts', id, job.checkpoint);
      } catch {
        job.note.textContent = 'Cannot save progress. Keep this tab open.';
      }
    }
  }
  label.textContent = 'Verifying original...';
  const result = await retry(() => api('finish', { id, tags }));
  if (result.state !== 'completed') throw new Error('Verification incomplete.');
}

function warn() {
  $('warning').hidden = jobs.size === 0;
}

async function pump() {
  if (running) return;
  running = true;
  while (navigator.onLine) {
    const job = [...jobs].find(item => item.pending);
    if (!job) break;
    job.pending = false;
    job.button.hidden = true;
    const { id } = job.data;
    try {
      await transfer(job);
    } catch (error) {
      job.label.textContent = `Failed: ${error.message}`;
      job.label.className = 'error';
      job.button.hidden = false;
      if ([400, 413, 422].includes(error.status)) {
        job.dismiss = true;
        job.button.textContent = 'Dismiss local copy';
        job.button.onclick = async () => {
          if (!confirm('Remove this local copy? Save it to your device first if needed.')) return;
          try {
            await job.saving;
            if (job.saved) {
              await save('files', id, null);
              await save('parts', id, null);
            }
            jobs.delete(job);
            if (job.url) URL.revokeObjectURL(job.url);
            job.button.closest('article').remove();
            warn();
          } catch {
            job.note.textContent = 'Could not remove this local copy.';
          }
        };
      }
      if (error.status === 503) job.checkpoint = null;
      if (navigator.onLine && !error.status) api('failed', { id }).catch(err => console.warn(err.message));
      continue;
    }
    job.progress.value = job.data.size;
    job.label.textContent = 'Completed - thank you!';
    jobs.delete(job);
    job.button.remove();
    job.data.file = null;
    job.note.textContent = '';
    await job.saving;
    if (job.saved) {
      try {
        await save('files', id, null);
        await save('parts', id, null);
      } catch {
        job.note.textContent = 'Uploaded, but local cache cleanup failed.';
      }
    }
  }
  running = false;
  warn();
  if (navigator.onLine) refresh();
}

async function enqueue(data, restored = false) {
  const card = document.createElement('article');
  const title = document.createElement('strong');
  title.textContent = `${data.kind === 'image' ? 'Photo' : 'Video'} - ${data.file.name}`;
  const label = document.createElement('div');
  label.textContent = 'Pending';
  const progress = document.createElement('progress');
  progress.max = data.size;
  progress.value = 0;
  const button = document.createElement('button');
  button.className = 'link';
  button.textContent = 'Retry';
  button.hidden = true;
  const note = document.createElement('small');
  note.textContent = restored ? 'Recovered from this browser.' : 'Saving in this browser. Do not refresh yet.';
  card.append(title, label, progress, button, note);
  $('queue').prepend(card);
  const job = { data, label, button, progress, note, saved: restored };
  if (data.capture !== false) {
    const link = document.createElement('a');
    job.url = URL.createObjectURL(data.file);
    link.href = job.url;
    link.download = data.file.name;
    link.textContent = 'Save to device';
    card.append(link);
  }
  jobs.add(job);
  warn();
  button.onclick = () => {
    button.hidden = true;
    label.className = '';
    label.textContent = 'Pending';
    job.pending = true;
    pump();
  };
  job.saving = ready.then(async () => {
    if (restored) job.checkpoint = await load('parts', data.id);
    else {
      await save('files', data.id, data);
      note.textContent = 'Saved in this browser until verified. Reconnect to resume.';
    }
    job.saved = true;
  }).catch(() => {
    note.className = 'error';
    note.textContent = 'Not saved in this browser. Keep this tab open and save a separate device copy now.';
  });
  await job.saving;
  job.pending = true;
  pump();
}

const ready = new Promise((resolve, reject) => {
  const request = indexedDB.open('wedding-camera', 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore('files');
    request.result.createObjectStore('parts');
  };
  request.onsuccess = () => { db = request.result; resolve(); };
  request.onerror = () => reject(request.error);
});
ready.then(async () => {
  for (const data of await load('files')) {
    if (data.owner && data.owner !== owner) continue;
    if (!guest) enter(data.guest);
    enqueue(data, true);
  }
}).catch(() => { $('help').textContent = 'Local recovery unavailable. Keep this page open until uploads finish.'; });
addEventListener('beforeunload', event => {
  if (jobs.size) { event.preventDefault(); event.returnValue = true; }
});
addEventListener('online', () => {
  for (const job of jobs) if (!job.button.hidden && !job.dismiss) job.button.click();
  pump();
});
addEventListener('offline', () => {
  $('notice').textContent = 'Offline. Wait for the saved message and save a device copy before leaving.';
});
addEventListener('pageshow', refresh);
document.addEventListener('visibilitychange', () => {
  if (venue.name && !document.hidden && navigator.onLine) refresh();
});
