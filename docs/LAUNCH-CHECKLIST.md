# Launch checklist

## 1. Server (Render > your service > Environment)
| Variable | Value |
|---|---|
| `ADMIN_TOKEN` | a long random password (20+ characters) |
| `GIFT_SIGNING_KEY` | the private key from GIFT-SIGNING-KEY-PRIVATE.txt |
| `GIFTS_KV_URL`, `GIFTS_KV_TOKEN` | from upstash.com (free Redis, REST API section) |
| `BACKUP_SECRET` | 32+ random characters |
| `ADMIN_PASSKEYS` | after adding your passkey: Admin > Security > **Make permanent**, paste the value here. Passkeys pinned this way survive every restart and redeploy. |
| `PUBLIC_BASE_URL` | your server's https address (pins passkeys to it) |
| `APP_PACKAGE` | **delete it** if you ever set it, or set `com.phantomstrange.evolveapp` (the default is already the new one) |

Deploy, then open `/admin`: no yellow warnings, "Gift signing: On". Add a passkey in Security.

## 2. The app is now a NEW app: `com.phantomstrange.evolveapp`
- It installs next to the old one (different package). Uninstall the old build; friends install this one fresh.
- Settings, rooms and gifts of the old app do not carry over. Gift IDs come from the phone, so they stay the same.
- After installing: turn on Accessibility (Evolve), Device admin if you use it, Notification access, and Do Not Disturb access.
- Build a signed release APK (docs/PLAY_PROTECT.md), keep `evolve.jks` safe. Release builds use R8; if a release build crashes, set `isMinifyEnabled = false` in `app/build.gradle.kts`.

## 3. Five-minute test on a real phone before you share it
1. Start a 10 min session, open a blocked app: popup appears and sends you home.
2. Rooms: create a room, join from a second phone by typing the code, then by **Scan QR code**.
3. Apps tab: the app list scrolls and icons are tappable; the Reel limit card is the first item in the list.
4. Reel limit: switch on, set 5, swipe 5 reels in Instagram, Instagram closes. If it miscounts: Show diagnostics, screenshot, send it.
5. Send yourself a gift from /admin; "Check for gifts" in the app unlocks it.
6. Finish a session: fireworks and the pet's voice; passes earned.
7. Settings: try Non-Slop mode and one Light theme (gift it to yourself first).
