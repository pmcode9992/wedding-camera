# Wedding guest camera

One Cloudflare Worker serves the guest URL `/` and the couple's dashboard `/admin`.
One SQLite-backed Durable Object owns the upload records and settings.
Optional event tags are Pre wedding, Haldi & Dinner and Wedding & Reception.
Guest names are self-reported; reports group identical trimmed names. No guest can list or read originals.

## Local preview

Use Node 24 and npm. Run `npm ci`, `npm test`, `npm run build` (dry run) and
`npm run dev`. For dashboard testing, set `ADMIN_PASSWORD` in an untracked
`.dev.vars` file to a long random ASCII password. Sign in as `admin` in a
private browser window and close it when finished. Localhost uses simulated
R2 and a loopback-only part endpoint; it does not test R2 signatures or CORS.
Never set `LOCAL_UPLOAD` in production.

## Camera-only phone preview (no uploads)

Before deploying, confirm Cloudflare Access protects **all traffic** to
`wedding-camera-preview`, with only approved tester emails, email OTP and
one-hour sessions. Access is configured separately in the dashboard; this
configuration alone will not create it. Keep version preview URLs disabled.
Run `node preview\build.js` then `npx wrangler deploy --config wrangler.preview.jsonc`.
Check that a fresh private browser prompts for sign-in before showing the camera.
To take the preview offline, set `workers_dev` to `false` in the preview
configuration and deploy it again before removing any Access policy.
This separate Workers Free deployment checks Cloudflare's authenticated
email identity before serving any asset. It rejects non-read methods.
Access manages the allowlist and session length. Keep the account on Workers
Free to avoid metered Worker requests. The preview uses local blobs,
no R2 and no database. It does not test uploads. Never use the main deployment
command below for a zero-cost camera preview.

## Venue QR and rotating PINs

Before deployment, replace `YOUR-SUBDOMAIN` in `cors.json` and `public/admin.html`
with your Cloudflare workers.dev subdomain. After `npm ci`, generate a printable
QR locally using the guest origin from `cors.json`:

```powershell
node -e "require('qrcode').toFile('wedding-guest-qr.png',require('./cors.json').rules[0].allowed.origins[1]+'/',{width:1600,margin:5,errorCorrectionLevel:'Q'})"
```

Print `wedding-guest-qr.png` once. It contains only the guest URL, not a PIN.
Keep the `wedding-camera` Worker behind Access, including its `/admin`
dashboard. Do not put the separate `wedding-guest` Worker behind the
two-person Access allowlist. It has only the shared Durable Object binding,
no admin routes, R2 keys or original downloads. To deploy, first deploy
`wrangler.jsonc`, then `npx wrangler deploy --config wrangler.guest.jsonc`
and apply the two-origin R2 CORS file as below.

1. Guest entry starts closed. In `/admin`, load the album, choose the
   event and set the **final** closing time for the last event, in your
   current local time. Include time for queued uploads. Check the separate
   album upload settings are enabled with no earlier closing date.
2. Open entry, then display the generated six-digit PIN separately at
   the venue. Anyone with the link and current PIN can join. Do not
   publish the PIN with the QR. For a rehearsal use a short deadline:
   the final time is fixed until it expires.
3. At each event choose its name and generate a new PIN. New guests need
   the new PIN. Previous browser registrations continue until the final
   deadline. Closing guest entry pauses even registered guests. Reopening
   before the deadline preserves their registrations. Already signed
   part URLs can remain valid for ten minutes; allow time to finish before closing.
4. Guest sessions require cookies. Changing browser, clearing data, or
   using a private tab can consume another registration. There are 750
   registrations per event window and 2 GB per registered browser, not
   per name. Five failed PIN attempts trigger a one-minute browser cooldown;
   50 trigger a shared network cooldown. At the next window after expiry,
   old sessions are invalidated. The shared pool and stored originals remain.
5. The QR is not an identity check. Workers Free and Durable Objects have
   daily limits. Monitor them before and during the event. A 300 GB storage
   limit does not guarantee a maximum bill or uninterrupted service.

## Deploy the protected full app (metered storage)

The protected host is for two testers; the venue uses its own address. Keep
`RESTRICTED_TEST` set to `1`: 10 MB per photo, 100 MB per video, 240 GB
warning and 300 GB combined reservations and storage. These are decimal limits,
not a billing guarantee. The preview's Access policy does not carry over.
Protect **all traffic** on `wedding-camera` with the approved email policy and
one-hour sessions. Set `TESTER_EMAILS` to the same comma-separated list of
one or two addresses. Never set `LOCAL_UPLOAD` on the hosted Worker.

Each approved email starts with 2 GB across all names and event days. Files
from before this change count only toward the shared pool because their
owner was not recorded. With less than 100 MB remaining, the guest can
request more storage. Refresh `/admin` to grant 2 GB or decline. No email
notifications are sent. Guests can check the decision and retry queued files.
Approvals do not reserve shared capacity or raise the shared limit. The app
does not enforce a rupee budget or send spending alerts.

1. Use a Cloudflare account with R2 enabled. Run `npx wrangler login` and
   `npx wrangler r2 bucket create wedding-originals`. Use a **new, dedicated,
   private** default-jurisdiction bucket. Leave public development URLs and
   bucket custom domains off. Do not add other writers, existing objects or
   object expiration rules. Keep the default cleanup of unfinished multipart
   fragments only. The name in the Worker binding and signing path must match.
2. Create an R2 Object Read & Write API token scoped only to that bucket.
   Use `npx wrangler deploy` to create the Worker (uploads fail closed without
   credentials). Choose its stable HTTPS URL or attach a custom domain to
   the Worker. Replace the origin in `cors.json` with that exact origin
   without a trailing slash, then run
   `npx wrangler r2 bucket cors set wedding-originals --file cors.json`.
3. Set the following with Wrangler's interactive prompts, not in source:

   ```powershell
   npx wrangler secret put ADMIN_PASSWORD
   npx wrangler secret put TESTER_EMAILS
   npx wrangler secret put ACCOUNT_ID
   npx wrangler secret put R2_ACCESS_KEY_ID
   npx wrangler secret put R2_SECRET_ACCESS_KEY
   ```

4. Open `/admin`, click **Load or refresh album**, and sign in as `admin`
   with the `ADMIN_PASSWORD` secret. If forgotten, replace that secret on
   `wedding-camera` and deploy the change. Set a closing time in the browser's
   local time zone. Pausing or closing stops **new** reservations; in-flight
   transfers can finish. Share only the guest URL with approved testers. Consider Cloudflare
   rate limits on new reservations with allowance for guests sharing venue Wi-Fi.
5. Use a desktop Chromium browser for folder export. Choose an empty folder;
   the export streams each verified original and writes a JSON manifest with
   guest, day, type and timestamps. Individual downloads work independently.
   Browser previews depend on local codec support.

## Storage and recovery

All files use multipart R2 (one part for small files). Each 16 MiB slice gets
a ten-minute PUT URL signed for its exact length. Original bytes are not
re-encoded. Completion checks object size and detects MIME from up to 64 KiB
of signature data, comparing against declared type and capture kind. This is
format identification, not full decoding. Mismatches remain private, count
toward storage and are excluded from gallery/export. No committed object is
automatically deleted.

The unrestricted local test profile counts decimal GB. Reservations plus stored bytes warn at 80 GB and
cannot exceed 95 GB, leaving 5 GB headroom under 100 GB. This is an application
limit, not a provider-wide billing cap. Never reset the Durable Object or
change its identity while keeping the bucket. An hourly alarm reconciles
unfinished uploads idle for 24 hours and releases reservations only after
aborting incomplete parts or accounting for the committed object.

An already loaded page accepts camera captures and multiple gallery files
without connectivity. Wait for the browser-saved message before refreshing.
The queue caches pending files and acknowledged parts in IndexedDB where
possible. Keep the tab open. After interruption reconnect and reopen the
same URL in the same browser profile and account; a fresh login needs a
connection. An expired reservation restarts from local bytes.
Use **Save to device** on a camera capture before leaving the page for a
separate original in Downloads or Files. This is not automatic camera-roll
storage. Verified files leave the browser queue. For irreplaceable moments,
use the phone's standalone camera and upload from the gallery later.
Browser eviction, private browsing or insufficient device space can prevent
recovery. Offline failures may remain listed as active until reconciliation.

## Pre-event acceptance checks

Local tests simulate concurrent guest reservations, parallel photo uploads,
multipart recovery with a synthetic video container, original byte comparison,
access controls, rejection, pause/close and threshold races. They do not
establish production capacity or native-camera behavior.

Before sharing the link, use a separate staging deployment and bucket:

- On physical iPhone Safari and Android Chrome, exercise both buttons, permission
  denial, cancellation, repeated captures and automatic upload after confirmation.
  The browser decides whether to offer a chooser; `capture` cannot force a camera.
- Test actual JPEG/HEIC and MP4/MOV recordings, including a multi-GB video.
  Confirm cross-origin PUTs return readable ETags and compare downloaded bytes
  to the exact files returned by the browser, not the phone's camera roll.
- Switch networks, go offline mid-part, reload, test limited device storage,
  and verify retry, admin counts, day tags, private previews and folder export.
- Rehearse peak traffic with 500 simulated clients on staging. Check latency,
  R2 usage, Durable Object limits and Cloudflare plan budgets before the event.
