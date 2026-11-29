# Developer gifts: setup

The rooms backend (v2.1.0+) now also delivers **gifts** to single phones by their 12-digit gift ID. Same server and address the app already uses for group rooms, nothing new to deploy.

## 1. Make gifts survive restarts (free, 5 minutes)
Render's free plan has no disk and restarts the service often, so gifts kept only in memory would disappear. Pick one:

**A. Upstash Redis (free, recommended)**
1. Sign up at upstash.com, create a **Redis** database (any region, free plan).
2. Open the database > **REST API** section and copy `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.
3. In Render > your service > Environment add `GIFTS_KV_URL` (the URL) and `GIFTS_KV_TOKEN` (the token). Save; Render redeploys.

**B. A disk file** (paid Render plan with a Disk, or your own PC): set `GIFTS_FILE=/var/data/gifts.json`.

**C. Nothing**: gifts live in memory and are lost on restart. Fine for a quick test; the admin page shows a warning.

## 2. Send a gift
1. Make sure `ADMIN_TOKEN` (16+ characters) is set on Render (same one as the ops dashboard).
2. Open `https://YOUR-SERVER.onrender.com/admin/gifts`, paste the token.
3. Type the friend's 12-digit ID (Settings > Gifts in the app, Copy button), choose what to send (a theme, a watch dial, random, everything, pro for N days), press **Send gift**.
4. On the phone: Settings > Gifts > Check for gifts > Claim.

## API (for reference)
Phone: `GET /api/gifts/:id?includeClaimed=1`, `POST /api/gifts/:id/claim` with `{"giftId":"..."}` or `{"claimAll":true}`.
Admin (Bearer ADMIN_TOKEN): `GET /admin/api/gifts?fingerprint=&status=pending|claimed`, `POST /admin/api/gifts`, `DELETE /admin/api/gifts/:id`.

## Rules the server enforces
12-digit ID, 5 categories (subscription, timer_skin, room_perk, feature_unlock, random_gift), title up to 80 and message up to 280 characters, payload up to 2000 characters, at most 50 unclaimed gifts per phone, 5000 gifts in total (oldest claimed ones are dropped first), optional expiry for unclaimed gifts (claimed gifts never expire), 30 gift requests per minute per IP.

## Honest limits
- The gift ID is the only key: anyone who knows a phone's ID can read or claim its gifts. Use gifts for cosmetic rewards only.
- Without Upstash or a disk, a restart wipes gifts.
- Tests: `npm test` includes `test-gifts.js` (API, claim rules, expiry, file persistence) and `test-gifts-kv.js` (fake Upstash).
