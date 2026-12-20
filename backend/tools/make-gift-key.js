'use strict';
/**
 * Makes a new gift signing key pair (ECDSA P-256).
 *   node tools/make-gift-key.js
 * PRIVATE key  -> Render environment variable GIFT_SIGNING_KEY (never commit it, never put it in the app).
 * PUBLIC key   -> app/src/main/java/com/phantomstrange/evolveapp/data/Gifts.kt, GiftConfig.GIFT_PUBLIC_KEY_B64, then rebuild the app.
 * Gifts signed with the old key stop working in apps built with the new public key, so change both together.
 */
const crypto = require('crypto');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
console.log('GIFT_SIGNING_KEY (private, keep secret):\n' + privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') + '\n');
console.log('GIFT_PUBLIC_KEY_B64 (public, goes in the app):\n' + publicKey.export({ type: 'spki', format: 'der' }).toString('base64'));
