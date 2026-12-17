import { AwsV4Signer } from 'aws4fetch';
import { fileTypeFromBuffer } from 'file-type';

export const PART = 16 * 1024 * 1024;
export const WARN = 80e9;
export const STOP = 95e9;
export const CAP = 100e9;
export const TTL = 24 * 3600 * 1000;

const formats = new Set([
  'image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp',
  'image/avif', 'image/gif', 'image/heic-sequence', 'image/heif-sequence',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/3gpp', 'video/3gpp2',
  'video/x-m4v', 'video/x-msvideo',
]);

export function normalize(mime) {
  const type = mime.split(';')[0].trim().toLowerCase();
  return new Map([
    ['image/jpg', 'image/jpeg'], ['video/mov', 'video/quicktime'],
    ['video/x-quicktime', 'video/quicktime'], ['video/x-m4v', 'video/mp4'],
    ['image/heif', 'image/heic'], ['application/octet-stream', ''],
  ]).get(type) ?? type;
}

export function allowed(kind, mime) {
  return ['image', 'video'].includes(kind) && (!mime ||
    (mime.startsWith(`${kind}/`) && formats.has(mime)));
}

export async function identify(bytes, kind, mime) {
  let type;
  try {
    type = await fileTypeFromBuffer(bytes);
  } catch (error) {
    if (error.name !== 'EndOfStreamError' && !(error instanceof RangeError)) throw error;
  }
  if (!type || !allowed(kind, type.mime) || (mime && normalize(type.mime) !== mime)) return null;
  return type;
}

export function signedPart(env, row, number, length) {
  const url = new URL(`https://${env.ACCOUNT_ID}.r2.cloudflarestorage.com/wedding-originals/${row.id}`);
  url.searchParams.set('uploadId', row.upload);
  url.searchParams.set('partNumber', number);
  url.searchParams.set('X-Amz-Expires', '600');
  // Bind the browser-generated Content-Length so a part cannot exceed its reservation.
  return new AwsV4Signer({
    accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    method: 'PUT', service: 's3', region: 'auto', signQuery: true, allHeaders: true,
    url, headers: { 'content-length': String(length) },
  }).sign().then(result => result.url.toString());
}
