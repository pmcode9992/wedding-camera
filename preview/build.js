import { mkdir, readFile, writeFile } from 'node:fs/promises';

const output = new URL('../.wrangler/camera-preview/', import.meta.url);
await mkdir(output, { recursive: true });
const html = (await readFile(new URL('../public/index.html', import.meta.url), 'utf8'))
  .replace(/<div id="upload-tools">[\s\S]*?<\/div>/, '')
  .replace('Share a moment with the two of us.', 'Camera test only. Nothing is uploaded.')
  .replace('Confirm your shot in the camera to upload automatically.', 'Confirm your shot to preview it here.')
  .replace(/<p id="warning".*?<\/p>/, '')
  .replace(/<footer>.*?<\/footer>/, '<footer>Only the last capture is shown. Reload to clear it.</footer>');
if (/upload automatically|upload may|uploads finish/.test(html)) throw new Error('Unexpected preview copy');
const files = {
  '/': ['text/html', html],
  '/style.css': ['text/css', await readFile(new URL('../public/style.css', import.meta.url), 'utf8')],
  '/events.js': ['text/javascript', await readFile(new URL('../public/events.js', import.meta.url), 'utf8')],
  '/camera.js': ['text/javascript', await readFile(new URL('camera.js', import.meta.url), 'utf8')],
};
await writeFile(new URL('files.js', output), `export default ${JSON.stringify(files)};\n`);
