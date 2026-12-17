import { events } from './events.js';

const $ = id => document.getElementById(id);
for (const [id, name] of events) $('day').add(new Option(name, id));
let preview;

$('welcome').onsubmit = event => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (!name) return $('name').focus();
  $('guest').textContent = `Hi, ${name}`;
  $('welcome').hidden = true;
  $('camera').hidden = false;
};
$('change').onclick = () => {
  $('camera').hidden = true;
  $('welcome').hidden = false;
  $('queue').replaceChildren();
  if (preview) URL.revokeObjectURL(preview);
  $('name').focus();
};

function help() {
  $('help').textContent = 'No camera? Open this link in Safari on iPhone or Chrome on Android. Allow camera and microphone access in Settings. Some browsers only show a file picker.';
}

for (const [kind, button] of [['image', 'photo'], ['video', 'record']]) {
  const input = $(kind);
  if (!('capture' in input)) help();
  $(button).onclick = () => input.click();
  input.oncancel = help;
  input.onchange = () => {
    const file = input.files[0];
    input.value = '';
    if (!file) return help();
    if (preview) URL.revokeObjectURL(preview);
    preview = URL.createObjectURL(file);
    const card = document.createElement('article');
    const title = document.createElement('strong');
    title.textContent = `${kind === 'image' ? 'Photo' : 'Video'} captured - not uploaded`;
    const info = document.createElement('p');
    const day = events.get(Number($('day').value));
    info.textContent = [day, file.type, `${(file.size / 1e6).toFixed(2)} MB`].filter(Boolean).join(' | ');
    const media = document.createElement(kind === 'image' ? 'img' : 'video');
    media.width = Math.max(100, $('queue').clientWidth - 46);
    media.controls = true;
    media.playsInline = true;
    media.onerror = () => media.replaceWith('This browser cannot preview the captured format.');
    media.src = preview;
    card.append(title, info, media);
    $('queue').replaceChildren(card);
    card.scrollIntoView({ block: 'nearest' });
  };
}
