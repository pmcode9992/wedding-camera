import { events } from './events.js';

const $ = id => document.getElementById(id);
let files = [];
let page;
const gb = bytes => `${(bytes / 1e9).toFixed(3)} GB`;
const original = file => `/api/admin/original/${file.id}`;
for (const [id, name] of events) $('active-day').add(new Option(name, id));

function renderEntrance(gate) {
  $('entry-state').textContent = gate.open ? `${events.get(gate.day)} - PIN: ${gate.pin}` : 'Guest entry closed';
  $('registrations').textContent = `${gate.registered} of 750 browser registrations`;
  $('rotate').textContent = gate.open ? 'Generate a new PIN' : 'Open and generate PIN';
  $('close-entry').disabled = !gate.day || gate.deadline <= Date.now();
  $('active-day').value = gate.day || 3;
  const date = new Date(gate.deadline);
  const locked = gate.deadline > Date.now();
  $('deadline').disabled = locked;
  $('deadline').value = locked ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  $('deadline').dataset.locked = locked ? date.toISOString() : '';
}

async function changeEntrance(action) {
  $('entry-error').textContent = '';
  $('rotate').disabled = true;
  try {
    const body = { action };
    if (action === 'rotate') {
      body.day = Number($('active-day').value);
      body.deadline = $('deadline').dataset.locked || new Date($('deadline').value).toISOString();
      if (!confirm(`Open ${events.get(body.day)} and replace the current PIN? Final close: ${new Date(body.deadline).toLocaleString()}. This time is fixed until expiry.`)) return;
    }
    renderEntrance(await admin('entrance', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
  } catch (error) {
    $('entry-error').textContent = error.message;
  } finally {
    $('rotate').disabled = false;
  }
}

$('entrance').onsubmit = event => {
  event.preventDefault();
  changeEntrance('rotate');
};
$('close-entry').onclick = () => changeEntrance('close');

async function admin(path, options) {
  const response = await fetch(`/api/admin/${path}`, options);
  if (!response.ok) throw new Error(`Admin request failed (${response.status}).`);
  return response.json();
}

function activity(reset) {
  if (reset) {
    page = 0;
    $('list').replaceChildren();
  }
  const filter = $('filter').value;
  const rows = files.filter(f => filter === 'all' || f.state === filter || (filter === 'failed' && f.error));
  for (const f of rows.slice(page, page + 100)) {
    const tr = $('list').insertRow();
    for (const value of [new Date(f.updated).toLocaleString(), f.guest, events.get(f.day) || '-',
      `${f.kind} (${(f.size / 1e6).toFixed(1)} MB)`, f.error || f.state]) tr.insertCell().textContent = value;
    if (f.state !== 'completed') continue;
    const cell = tr.insertCell();
    const link = document.createElement('a');
    link.href = original(f);
    link.textContent = 'Download';
    const preview = document.createElement('button');
    preview.className = 'link';
    preview.textContent = 'View';
    preview.onclick = () => {
      const media = document.createElement(f.kind === 'image' ? 'img' : 'video');
      media.width = 240;
      media.controls = true;
      media.onerror = () => { media.replaceWith('No preview. '); };
      media.src = `/api/admin/preview/${f.id}`;
      preview.replaceWith(media);
    };
    cell.append(preview, link);
  }
  page += 100;
  $('more').hidden = rows.length <= page;
}

async function refresh() {
  $('notice').textContent = '';
  $('refresh').disabled = true;
  try {
    const rows = [];
    let report;
    do {
      report = await admin(`report?offset=${rows.length}`);
      rows.push(...report.files);
    } while (report.files.length === 500);
    files = rows.sort((a, b) => b.updated - a.updated);
    const { stored, reserved, cap, warn, stop, enabled, closes, reason } = report;
    renderEntrance(report.entrance);
    $('meter').max = cap;
    $('meter').value = stored + reserved;
    $('usage').textContent = `${gb(stored)} stored (including rejected) + ${gb(reserved)} reserved / ${gb(cap)}. Stop at ${gb(stop)}.`;
    $('warning').textContent = `${stored + reserved >= warn ? `Warning: ${gb(warn)} threshold reached. ` : ''}${reason}`;
    $('requests').replaceChildren();
    if (!report.requests.length) $('requests').textContent = 'No pending requests.';
    for (const item of report.requests) {
      const row = document.createElement('div');
      row.className = 'line';
      row.textContent = `${item.name ? `${item.name} (${item.email.slice(-6)})` : item.email}: ${gb(item.used)} of ${gb(item.limit)} including reservations`;
      for (const approve of [true, false]) {
        const button = document.createElement('button');
        button.className = 'link';
        button.textContent = approve ? 'Grant 2 GB' : 'Decline';
        button.onclick = async () => {
          button.disabled = true;
          try {
            await admin('space', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ request: item.request, approve }),
            });
            await refresh();
          } catch (error) {
            $('notice').textContent = error.message;
            button.disabled = false;
          }
        };
        row.append(button);
      }
      $('requests').append(row);
    }
    $('enabled').checked = enabled;
    const date = new Date(closes);
    $('closes').value = closes ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
    const done = files.filter(f => f.state === 'completed');
    const photos = done.filter(f => f.kind === 'image').length;
    const counts = [...events, [0, 'Untagged']].map(([day, name]) =>
      `${name}: ${done.filter(f => f.day === day).length}`);
    $('totals').textContent = `${photos} photos, ${done.length - photos} videos. ${counts.join(', ')}.`;
    const guests = new Map();
    for (const f of done) guests.set(f.guest, (guests.get(f.guest) || 0) + 1);
    $('guests').replaceChildren();
    for (const [name, count] of guests) {
      const line = document.createElement('div');
      line.textContent = `${name}: ${count}`;
      $('guests').append(line);
    }
    activity(true);
    $('dashboard').hidden = false;
  } catch (error) {
    $('notice').textContent = error.message;
  } finally {
    $('refresh').disabled = false;
  }
}

$('refresh').onclick = refresh;
$('more').onclick = () => activity(false);
$('filter').onchange = () => activity(true);
$('settings').onsubmit = async event => {
  event.preventDefault();
  try {
    await admin('settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: $('enabled').checked,
        closes: $('closes').value ? new Date($('closes').value).toISOString() : '' }),
    });
    await refresh();
  } catch (error) {
    $('notice').textContent = error.message;
  }
};

$('export').onclick = async () => {
  if (!window.showDirectoryPicker) {
    $('result').textContent = 'Open this dashboard in desktop Chrome or Edge for bulk export.';
    return;
  }
  $('export').disabled = true;
  try {
    const folder = await window.showDirectoryPicker({ mode: 'readwrite' });
    const done = files.filter(f => f.state === 'completed');
    let count = 0;
    for (const f of done) {
      $('result').textContent = `Exporting ${count + 1} of ${done.length}...`;
      const handle = await folder.getFileHandle(`${f.id}.${f.ext}`, { create: true });
      const response = await fetch(original(f));
      if (!response.ok || Number(response.headers.get('Content-Length')) !== f.size) throw new Error(`Download failed: ${f.id}`);
      await response.body.pipeTo(await handle.createWritable());
      count++;
    }
    const manifest = await folder.getFileHandle('wedding-manifest.json', { create: true });
    const writer = await manifest.createWritable();
    await writer.write(JSON.stringify(done.map(f => ({ ...f, event: events.get(f.day) ?? null })), null, 2));
    await writer.close();
    $('result').textContent = `Exported ${count} originals and manifest.`;
  } catch (error) {
    $('result').textContent = `Export stopped: ${error.message}`;
  } finally {
    $('export').disabled = false;
  }
};
