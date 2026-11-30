# Security audit (30 Nov 2026) and what to set

## What was tested
- **Backend, live attack battery** (`test-attack.js`, runs in `npm test`): hostile URLs and paths (traversal, encoded nulls, absolute-form request lines, 5 KB paths), every HTTP method, CORS, header injection, prototype pollution through JSON, hostile bodies (arrays, nested, huge numbers, wrong types, oversized), bidi/zero-width/control characters, XSS in topics and gift titles, cross-room and cross-member isolation, token guessing, host-only actions, timer cheating, admin auth (no token in the URL, Bearer only, brute-force limit, no secrets or room codes in any admin output), gift isolation between devices, forged or tampered backups, burst load. The older fuzz test sends 4000 hostile requests. All 12 backend suites pass.
- **Android app, code review:** manifest (exported components, backup, cleartext, permissions), TLS and trust overrides, dynamic code loading, WebViews, reflection, hidden unlock codes or debug switches, hard-coded secrets, logging of tokens, pending intents, the invite deep link, accessibility and device-admin scope, CI signing.

## Backdoors
None found: no hidden routes, master codes, debug unlocks, remote code, tracking or hard-coded keys. Accessibility reads window changes only (no screen content), device admin asks for no policies, the only network use is to the server address the user chose over HTTPS.

## Holes found and closed
1. **Gifts could be forged.** The app trusted whatever its server returned, so anyone running their own copy of this backend (or a man in the middle) could unlock every theme and dial. Gifts are now **signed** (ECDSA P-256). The app only honours a gift whose signature verifies, is addressed to its own gift ID, and is unmodified (the payload used is the signed text). A rogue server can neither add nor replace a real gift.
2. **Hostile server answers:** the app now refuses answers over 512 KB and no longer follows redirects.
3. **`/lb/status` (optional balancer)** showed internal server addresses to anyone. Removed.
4. **Stale old backend inside the app zip** (v1, without any of the fixes) is replaced with the current one so nobody deploys it by mistake.

## You must do this once (gifts stop working until you do)
1. Render > your service > Environment > add **GIFT_SIGNING_KEY** = the private key from `GIFT-SIGNING-KEY-PRIVATE.txt`. The admin console shows "Gift signing: On" when it works, and a yellow warning when it is off.
2. Never put that private key in the app, GitHub or a chat. Treat it like ADMIN_TOKEN.
3. Prefer your own key? Run `node tools/make-gift-key.js`, put the private key on Render and the public key in `GiftConfig.GIFT_PUBLIC_KEY_B64` (Gifts.kt), rebuild the app. The shipped key pair was generated in the assistant's sandbox, so rotating it makes the key yours alone.

Public key in this build: `MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEMGZv4fK/Sf33iR1cbuJFN17H/v89ld8hxSnyeon1AQnAyr5A0j1OQaJ1vQtOheVc/Nf0GCC9p5Rf0t26JVBS8g==`

## Limits that remain (by design)
- The 12-digit gift ID is the only address: gifts are cosmetic only. 10^12 IDs plus a per-IP limit make guessing impractical.
- Anyone who joins a room via an invite link to an unfamiliar server shares their nickname with it. The app shows the server and warns when it differs from yours.
- A rooted phone or a modified APK can remove the blocker. No app can prevent that.
- Free-plan servers keep rooms in memory only.
