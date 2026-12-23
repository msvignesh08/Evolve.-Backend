# FocusOS groups backend

Tiny Node.js (18+) server with **no dependencies**. Room state is kept in memory only.

## Run locally
```
cd backend
npm start        # listens on PORT (default 3000)
npm test         # runs the integration tests
```

## Deploy on Render (free plan)
1. Push this repo to GitHub (the backend lives in the `backend/` folder next to the Android project).
2. Render dashboard → **New → Blueprint** and pick the repo (it reads `render.yaml` at the repo root),
   or **New → Web Service** with: Root Directory `backend`, Build `npm install`, Start `npm start`,
   Instance type **Free**, Health Check Path `/health`.
3. Your URL will look like `https://focusos-groups.onrender.com`. Check `/health`.

Free-plan facts (from Render's docs): the service sleeps after 15 minutes without traffic and takes about a minute to
wake; the filesystem is wiped on every restart, redeploy or spin-down; Render may restart a free service at any time.
So rooms can disappear. Clients must treat `404 Room not found` as "room ended" and ping `/health` first to wake the server.
While a group session is running, clients polling every few seconds keep it awake.

## API
All bodies and responses are JSON. After creating or joining, send `X-Member-Id` and `X-Token` on every other call.

| Call | Who | Notes |
|---|---|---|
| `GET /health` | anyone | `{ok, rooms}` |
| `POST /rooms` `{nickname, topic?, durationMin?}` | anyone | creates a room, caller becomes host. Returns `{code, memberId, token, room}` |
| `POST /rooms/:code/join` `{nickname}` | anyone | only while the room is in `lobby`; max 12 members; nicknames unique per room |
| `GET /rooms/:code/preview` | anyone with the code | topic, host and member names (used by the invite dialog) |
| `GET /r/:code` | anyone | HTML invite page for browsers: shows the room and a **Join in FocusOS** button |
| `GET /rooms/:code` | member | supports `If-None-Match`; members include `updatedAt` for live shared study time | poll every 3-5 s. Returns the room view |
| `POST /rooms/:code/settings` `{topic?, durationMin?}` | host | lobby only |
| `POST /rooms/:code/start` | host | sets `startAt = now + 5 s` and `endAt = startAt + duration` |
| `POST /rooms/:code/status` `{status, focusedMs}` | member | `focusing`, `paused`, `left` or `done` |
| `POST /rooms/:code/leave` | member | removes you in the lobby; marks you `left` once started; host passes to the next member |

Room view: `{code, topic, durationMin, status: lobby|running|done, startAt, endAt, serverNow, hostId, youAre, members:[{id, nickname, status, focusedMs, online, isHost}]}`.
Use `serverNow` to correct for clock differences: `offset = serverNow - deviceNow`, then start your local session at `startAt - offset`.

## Study groups (personal study time leaderboard)
Groups are **not rooms**. A room is a live session everyone starts together. A group is a standing circle of friends whose phones each report
how long they studied per day with their own timer, so the leaderboard shows personal study hours (today, 7 days, all time) without anyone
being online at the same time. The server only ever sees whole minutes per day, never what was studied.
Groups are kept in the same Upstash database as the gifts (`GIFTS_KV_URL` + `GIFTS_KV_TOKEN`) or in `groups.json` next to `GIFTS_FILE`; with neither they live in memory and are lost on restart.

| Call | Who | Notes |
|---|---|---|
| `POST /groups` `{nickname, name?, tzOffsetMin?, days?, olderMin?, status?}` | anyone | creates a group, caller is the host. Returns `{code, memberId, token, group}` |
| `POST /groups/:code/join` `{nickname, tzOffsetMin?, days?, olderMin?}` | anyone | up to 30 people; nicknames unique per group |
| `GET /groups/:code/preview` | anyone with the code | name and member names |
| `GET /g/:code` | anyone | HTML invite page showing the code |
| `GET /groups/:code` | member | ETag supported. `{code, name, serverNow, hostId, youAre, members:[{id, nickname, status, updatedAt, online, isHost, todayMs, weekMs, totalMs}]}` |
| `POST /groups/:code/sync` `{tzOffsetMin, days:[[day, minutes]...], olderMin, status, nickname?}` | member | the phone's regular report; **replaces** that phone's days and answers with the fresh board |
| `POST /groups/:code/settings` `{name}` | host | rename |
| `POST /groups/:code/leave` | member | host passes to the next person; the last one out closes the group |

`day` is the phone's local day number (`floor((localMillis) / 86400000)`), `days` covers the last 62 days, `olderMin` is everything before that. Today and the 7-day window are cut at each member's own midnight.
Admin console: the Rooms tab lists the groups (name and counts only) and can delete one.

## Operations
- **Admin console**: set `ADMIN_TOKEN` (16+ characters) and open `/admin`. One page, three tabs. *Overview*: uptime, rooms, requests per minute, latency percentiles, cache hits (304), rate limits and the last 50 errors. *Rooms*: every live room (topic, status, people online, age, idle time), capacity, the server's limits, and buttons to close one room or all finished rooms. Join codes, nicknames and tokens are never shown. *Gifts*: send a theme, dial or Pro to one phone's 12-digit gift ID, and see or delete recent gifts. The old `/admin/gifts` page still works.
- **Logs**: one JSON line per event; `X-Request-Id` ties a response to its log line. `LOG_LEVEL=debug` logs every request.
- **Caching**: `GET /rooms/:code` supports `ETag` / `If-None-Match` (304). Only `/static/*` is publicly cacheable.
- **Load balancer**: `npm run lb` with `TARGETS=...` (see `lb/balancer.js`); instances need `INSTANCE_ID` and `INSTANCE_COUNT`.
- **Tests**: `npm test` (integration, security, cache, fuzz, load balancer, shutdown) and `npm run loadtest`.

## Environment variables
`PORT` (set by Render), `ADMIN_TOKEN`, `APP_DOWNLOAD_URL`, `APP_PACKAGE` (default `com.phantomstrange.evolveapp`), `PUBLIC_BASE_URL` (only if the auto-detected address is wrong), `TRUST_PROXY_HOPS` (default 1; use 0 when running without a proxy), `LOG_LEVEL`, `START_DELAY_MS`, `MAX_ROOMS`, `RATE_LIMIT_PER_MIN`, `CREATE_LIMIT_PER_MIN`, `JOIN_LIMIT_PER_MIN`, `INSTANCE_ID`, `INSTANCE_COUNT`.

## Limits and safety
- Rooms expire after 6 h idle (30 min after finishing). Max 500 rooms, 12 members each.
- 300 requests/min per IP, 4 KB request bodies. Tokens are random and compared in constant time.
- No accounts or personal data beyond a nickname. Room codes use 6 unambiguous characters (about 1 billion combinations).

## Other hosts
The server is plain Node with no dependencies, so it also runs on Fly.io, Railway, Koyeb or Google Cloud Run (start command `npm start`, listen on `$PORT`).
Vercel is not a good fit: serverless functions can't keep rooms in memory. Firebase or Supabase would replace this server entirely (realtime instead of polling).

## Console login (v2.0)

`/admin` signs in with a username and password. Set on Render: `ADMIN_TOKEN` (16+ chars, required), `ADMIN_USER` (default `admin`) and `ADMIN_PASSWORD` (if unset, the token is the first password). Passwords changed on the page only survive restarts if `ADMIN_AUTH_FILE` or `GIFTS_FILE` points at a disk, so on Render's free plan set `ADMIN_PASSWORD`. "Forgot password" emails a 6-digit code: set `ADMIN_EMAIL` and `RESEND_API_KEY` (free at resend.com, optional `MAIL_FROM`). Passkeys work too, and Gifts asks for the password or a passkey again.

## Themes

The console has three themes (Light, Dark, Signature) and a Liquid Glass switch, both at the bottom of the sidebar. The choice is remembered in the browser. Fonts (Inter and Newsreader) are built into the page, so nothing is loaded from the internet.
