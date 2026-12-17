import { mkdir, readFile, writeFile } from 'node:fs/promises';

// Bundle only the guest and admin pages so Access identity reaches the Worker directly.
const files = {};
for (const name of ['index.html', 'admin.html', 'join.html', 'join.js', 'camera.js', 'admin.js', 'events.js', 'style.css']) {
  const type = name.endsWith('.html') ? 'text/html' : name.endsWith('.js') ? 'text/javascript' : 'text/css';
  files[`/${name}`] = [type, await readFile(new URL(`../public/${name}`, import.meta.url), 'utf8')];
}
const output = new URL('../.wrangler/wedding/', import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL('files.js', output), `export default ${JSON.stringify(files)};\n`);
