# Set up the Evolve Rooms backend (free), step by step

## What "free" really means
No host gives an unlimited free server any more. Render's free web service is the best fit for this project:
- 750 free instance hours per month **per workspace** (one service on all month is about 744 hours).
- It **sleeps after 15 minutes without traffic** and takes **about 1 minute** to wake. The app shows an estimated-time banner while it wakes.
- Its disk is wiped on every restart or redeploy, so rooms live in memory. **Evolve 2.7 handles this**: every phone in a room keeps an encrypted backup and puts the room back when the server returns (see "Rooms survive restarts" below).
(Source: Render's "Deploy for Free" documentation.)

## Part 1 - Put the project on GitHub (about 5 minutes)
1. Unzip `the latest Evolve zip`. Open the `FocusOS2` folder: it contains `app/`, `backend/`, `docs/`, `render.yaml` and more.
2. Copy **everything inside** `FocusOS2` into your local clone of `msvignesh08/FocusOS` (so `render.yaml` is at the top level of the repo).
3. In a terminal inside that folder (Git Bash or PowerShell):
   ```
   git add .
   git commit -m "Evolve 2.7: rooms backup, service heartbeat"
   git push
   ```
   If git asks for a login, use a GitHub personal access token as the password, or set up SSH keys (see `docs/SECURITY.md`). GitHub Desktop or the web "Upload files" button also work.

## Part 2 - Deploy on Render (about 10 minutes)
1. Go to render.com and choose **Sign in with GitHub**. Allow access to the `FocusOS` repository.
2. **New > Blueprint**, pick the repo, then **Apply**. Render reads `render.yaml` and creates the service `focusos-groups` (free plan, root directory `backend`).
   *If the Blueprint step complains*, use **New > Web Service** instead: pick the repo and set Root Directory `backend`, Runtime `Node`, Build Command `npm install`, Start Command `npm start`, Instance Type **Free**, Health Check Path `/health`.
3. Open the service > **Environment** and add:
   | Variable | Value | Why |
   |---|---|---|
   | `BACKUP_SECRET` | **created for you** by the Blueprint (`generateValue`). With a manual Web Service, add it yourself: 32+ random characters | seals the room backups. Never change or delete it, or old backups stop working. |
   | `ADMIN_TOKEN` | a long random string (16+ characters) | turns on the `/admin` ops dashboard. Leave it out to keep the dashboard off. |
   | `APP_DOWNLOAD_URL` | link to your APK (for example a GitHub Release) | the invite page shows "Get the app" |
   To make a token: PowerShell `-join ((48..57)+(97..122) | Get-Random -Count 32 | % {[char]$_})` or `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"`. Keep it secret.
   `TRUST_PROXY_HOPS` defaults to 1, which is right for Render (one proxy in front).
4. Wait until the service says **Live**. Copy its URL, for example `https://focusos-groups-abcd.onrender.com`.
5. Check it in a browser:
   - `https://YOUR-URL/health` shows `{"ok":true,...}` (the first visit can take about a minute).
   - `https://YOUR-URL/admin` asks for your admin token and shows the live dashboard.

## Part 3 - Connect the app and test with a friend
1. Build and install the app (Android Studio > Build APK, or download the APK from the GitHub Actions run).
2. First launch: accept the terms, read the privacy dialog, go through the permission steps.
3. **Rooms** tab > paste your Render URL > **Save and connect**. If the server was asleep you will see "Starting the server..." with a countdown of about a minute.
4. Enter your name, create a room, tap **Invite friends** and send the link.
5. On the friend's phone: tap the link. The browser shows the room name, host and members. **Join in Evolve** opens the app, which asks to confirm and then joins the lobby. (They need the app installed.)
6. Host taps **Start for everyone**. All phones start the focus session together, and everyone's study time is shown live with a "Together" total.

## Part 4 - Set up a backup server (if one fails)
Rooms live on one server only, so the plan is a second, independent copy:
1. Deploy the **same repo** again as a second service:
   - Best: a **second Render account** (free workspace hours are per workspace, so two always-awake services in one workspace would exceed 750 hours), or
   - another host that runs Node (`npm start`, listens on `$PORT`): for example Google Cloud Run (has an always-free tier but needs a credit card and a Docker setup). Fly.io, Koyeb and Railway no longer offer a free tier for new accounts.
2. Set the same environment variables on it. Check its `/health`.
3. In the app: **Rooms > Manage servers > Add a server link**, paste the backup URL, **Add and check**. The list shows each server as OK with its response time, or Down.
4. If the main server fails: open **Manage servers** and tap **Use this server** on the backup. (After a failed request the app also offers to switch to your saved backup.) Create a new room there and send the new invite; invite links include the server, so friends switch automatically when they open them.
5. Old rooms on the dead server are gone. That is expected.

## Optional extras
- **Keep it awake**: a free uptime monitor (UptimeRobot, cron-job.org) can request `/health` every 5 minutes so it never sleeps. This uses your 750 hours (enough for one service). Check Render's current terms first.
- **CDN**: not needed for the API. For APK downloads use a GitHub Release (served by GitHub's CDN). With a custom domain you could put Cloudflare in front and bypass the cache for `/rooms/*`, `/r/*`, `/admin/*` and `/health`.
- **Several instances behind the load balancer**: see `docs/ARCHITECTURE.md` and `backend/lb/balancer.js` (needs a host that allows more than one instance).

## Release the APK with a SHA-256 fingerprint
1. Make a signing key once: `keytool -genkeypair -v -keystore evolve.jks -alias evolve -keyalg RSA -keysize 2048 -validity 10000`. Keep it private and backed up. Never commit it.
2. Create `keystore.properties` next to `settings.gradle.kts` with `storeFile`, `storePassword`, `keyAlias`, `keyPassword`, then run **Build > Generate Signed Bundle / APK** or `gradle assembleRelease`.
3. `certutil -hashfile app-release.apk SHA256` and paste the hash in the GitHub Release notes.
4. Friends compare it with Settings > Diagnostics in the app.

## Troubleshooting
| Symptom | Fix |
|---|---|
| "Can't reach the server" | Probably waking up: wait a minute and try again. Check `/health` in a browser. |
| "Room has ended" | The server restarted (free plan). Create a new room. |
| Invite link does nothing | FocusOS must be installed. Tap the blue button on the page (browsers block automatic opening). |
| `/admin` gives 404 | `ADMIN_TOKEN` is missing or shorter than 16 characters. |
| Everyone gets 429 | Rate limit. Many phones behind one Wi-Fi share one address; raise `RATE_LIMIT_PER_MIN`. |
| Blueprint fails | Use the manual Web Service steps above. |
| Gradle unit tests misbehave on org.json | Make sure `testImplementation("org.json:json:20240303")` is in `app/build.gradle.kts`. |

## Rooms survive restarts (new in 2.7)
**Problem:** Render's free server sleeps and restarts, and it forgets every room each time.

**How it works**
1. Whenever the server answers a phone (create, join, every change in the room), it adds a **sealed backup** of the room: AES-256-GCM, key made from `BACKUP_SECRET`. Phones cannot read it or edit it, and it hides everyone's login hashes.
2. Each phone stores that backup **encrypted again on the device** with a key in the Android Keystore (AES-256-GCM, the key never leaves the phone's secure storage). The room login token is encrypted the same way.
3. When the server comes back empty, the phone's next check gets "room not found". It uploads its backup to `POST /rooms/restore`. The server decrypts it, checks that this phone's token belongs to a member inside, and rebuilds the room: topic, timer end time, members and their study time.
4. The other phones' old logins keep working (the backup carried them), so nobody has to rejoin. If two phones restore at once, the first wins and the second one is harmless.
5. Leaving a room deletes the phone's backup.

**Limits (honest)**
- A phone must be on and online to restore. Phones check every few seconds with the app open, and every 30 seconds through the accessibility service. While the server is waking up (about a minute) phones just retry.
- Backups older than the room's limit are refused: 6 hours without activity, or 30 minutes after a session ends.
- The backup is as fresh as the phone's last successful check. After a restore, someone's last few seconds of status can be missing until their next report.
- If you change `BACKUP_SECRET`, backups made before that stop working and rooms end as before.
- This keeps rooms alive across restarts. It does not make the free server stay awake.
- The server sees room data in memory (it has to), so this is encryption of stored copies, not end-to-end encryption.

**Test it yourself:** Render dashboard > your service > **Manual Deploy > Restart service** (or **Suspend** then **Resume**) while a room is open. After the server is Live again, both phones should still show the room.

## Developer gifts (v2.1)
The server also delivers themes and watch dials to single phones by 12-digit gift ID, with an admin page at `/admin/gifts`. See `docs/GIFTS_SETUP.md` (set `GIFTS_KV_URL` and `GIFTS_KV_TOKEN` so gifts survive restarts).
