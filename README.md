# Link Grabber

Local web app that downloads a list of file-host links **one at a time** through your own browser profile, saves them into one folder, then extracts every archive into its own folder.

- Sequential: the next download starts only after the previous file is fully complete.
- Runs in a minimized browser window using your real profile (cookies/sessions), via a small extension.
- Clicks the page's **Download** button for you; closes ad popups.
- Host-specific flows: **datanodes.to** (Continue → Turnstile quick check → Free download, skips the Premium button).
- If a Cloudflare "verify you are human" check appears, the window pops up so you can click it.
- Resume: links whose file already exists in the target folder are skipped.
- Multi-part RAR sets (`.part01.rar`, `.part02.rar`, …) extract once from the first part; `.zip`, `.7z`, `.7z.001` also supported.
- Native Windows folder picker for the destination.

## Requirements

- Windows, Node.js 20+
- Microsoft Edge or Google Chrome (Chromium-based)
- WinRAR or 7-Zip installed (for extraction)

## Setup

```bash
npm install
npm start          # opens http://localhost:4321
```

Load the extension once (in the browser profile you want to use):

1. Open `edge://extensions` (or `chrome://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension` folder of this repo.
3. Refresh the app page. The log shows **"Edge extension connected. Ready."**

Turn off *"Ask where to save each file"* in the browser's download settings, or every file will prompt.

## Usage

1. Paste links, one per line. A `#filename` fragment on each link (e.g. `https://host/abc#Name.part01.rar`) is used as the saved file name.
2. Pick the download folder.
3. Press **Start**. Press **Stop** at any time; the current partial download is deleted.

Files download to `<Downloads>\LinkGrabber\` first (browser extension limit), then the local server moves each one into your chosen folder. When all links succeed, archives are extracted.

## Phone

Watch and control downloads from a phone on the same Wi-Fi, and get a beep + vibration when a captcha needs someone at the desktop.

1. On the desktop page, press **Open on phone** and scan the QR code with the phone camera.
2. On the phone, tap **Turn on alerts**: a chime confirms it works, and **Test alarm** rings for 3 s. Browsers only allow sound after a tap, and that ends with every page load; after the first time, a tap anywhere on the page turns alerts back on. Keep the page open and the volume up.
3. The phone can paste links, Start and Stop. It can only save into folders already used on the desktop (offered as suggestions); choose a new folder on the desktop once first.

Notes:

- The desktop page must stay open: it is the hub that talks to the extension and moves/extracts files. The phone relays through `server.js`.
- First run: Windows Firewall asks whether Node may accept connections. Allow it on **Private** networks.
- Access is a secret token in the QR code, stored in `.phone-token`. Delete that file and restart to revoke every phone that has it.
- Plain-http pages can't use push notifications or wake locks, so the phone page plays a silent audio loop to stay alive when the screen locks (Android shows it as a playing media notification). The alarm sound also plays from the first tap, muted; a captcha only unmutes it, because phones block *starting* audio from a background page. If the browser is closed or the tab is swiped away, no alert arrives.
- Vibration only works while the page is on screen (Android blocks it otherwise; iPhone browsers have no vibration at all). The sound is the reliable part.
- The captcha itself must still be solved on the desktop: the check is tied to that browser session.

## How it works

```
public/        UI page (localhost:4321)
server.js      Express: folder picker, move files, extraction, log
lib/extractor.js  picks archive entry points, runs UnRAR / 7z
extension/     MV3 extension: bridge.js (page <-> extension), background.js (queue)
```

Each link opens in a fresh tab, because browsers block repeated scripted downloads from the same tab ("multiple automatic downloads").

## Supported hosts

By default the extension clicks the first button/link labelled **Download** on the page. Hosts whose flow doesn't fit that get a dedicated branch in `pageProbe()` (`extension/background.js`). `pageProbe` is serialized into the page by `chrome.scripting.executeScript`, so host logic must live inside its body.

The probe returns a state that `processItem()` acts on:

| State | Meaning | Effect |
|---|---|---|
| `cf` | Human check pending | After 15 s the minimized window pops up so you can solve it |
| `loading` | Page not ready / waiting | Re-probe in 1 s |
| `none` | No button found | Re-probe; times out as "No download button found" |
| `clicked` | Button clicked | Re-probe in 5 s unless a download started |

### datanodes.to

Two-step XFileSharing-style flow (checked Dec 2026):

1. `https://datanodes.to/<id>/<name>` lands on `/download`, step 1 of 2: a POST form (`op=download1`) whose submit `button[name=method_free]` reads **Continue**. The probe clicks it.
2. Step 2 of 2: an invisible Cloudflare Turnstile ("Quick check") fills `input[name="cf-turnstile-response"]`. While it's empty the probe returns `cf`, so a check that turns interactive pops the window up.
3. Once the token is set, the probe clicks the button whose text starts with **Free download**. A 5 s countdown ("Starting in 3s") runs and the download starts by itself. During the countdown the label no longer matches, so it isn't clicked twice.

Pitfalls the branch avoids by never falling through to the generic matcher:

- The premium **Download now** link (`a.dl-lane-buy`) sits next to the free button and matches `/download/`.
- After the download starts, the free button becomes **Download started — Didn't start? Click to try again**, which would trigger a duplicate.
- Ads may open new tabs; these are closed once the download starts, like on any host.

## Disclaimer

Only download content you have the right to download.
