import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  PLAYER_COOKIE_MAX_AGE_SECONDS,
  PLAYER_COOKIE_NAME,
  formatPlayerCookie,
  getPlayerId,
  parseCookieValue,
  resolvePlayerId,
  signPlayerId,
  verifySignedPlayerId,
} from '../../src/auth/cookie.ts';

describe('player_id cookie auth', () => {
  const secret = 'test-cookie-secret';

  it('signs and verifies a UUID v4 player ID', () => {
    const playerId = randomUUID();
    const token = signPlayerId(playerId, secret);

    assert.equal(verifySignedPlayerId(token, secret), playerId);
  });

  it('rejects tampered signatures, wrong secrets, malformed tokens, and non-UUID IDs', () => {
    const playerId = randomUUID();
    const token = signPlayerId(playerId, secret);
    const [id, sig] = token.split('.');
    assert.ok(id && sig);

    const flippedChar = sig.startsWith('A') ? 'B' : 'A';
    const tamperedSig = `${id}.${flippedChar}${sig.slice(1)}`;
    const tamperedId = `${randomUUID()}.${sig}`;

    assert.equal(verifySignedPlayerId(tamperedSig, secret), null);
    assert.equal(verifySignedPlayerId(tamperedId, secret), null);
    assert.equal(verifySignedPlayerId(token, 'different-secret'), null);
    assert.equal(verifySignedPlayerId(`${token}.extra`, secret), null);
    assert.equal(verifySignedPlayerId(playerId, secret), null);
    assert.equal(verifySignedPlayerId(signPlayerId('not-a-uuid', secret), secret), null);
    assert.equal(verifySignedPlayerId(`${id}.${sig}=`, secret), null);
  });

  it('extracts player_id from Cookie headers containing multiple cookies', () => {
    const playerId = randomUUID();
    const token = signPlayerId(playerId, secret);

    assert.equal(
      parseCookieValue(`theme=dark; ${PLAYER_COOKIE_NAME}=${token}; foo=bar`, PLAYER_COOKIE_NAME),
      token,
    );
    assert.equal(parseCookieValue(undefined, PLAYER_COOKIE_NAME), undefined);
    assert.equal(
      getPlayerId(
        { headers: { cookie: `a=1; ${PLAYER_COOKIE_NAME}=${token}` } },
        { cookieSecret: secret },
      ),
      playerId,
    );
    assert.equal(
      getPlayerId(
        { headers: { cookie: `${PLAYER_COOKIE_NAME}=bad.token` } },
        { cookieSecret: secret },
      ),
      null,
    );
  });

  it('formats cookie attributes and toggles Secure based on NODE_ENV', () => {
    const playerId = randomUUID();
    const devCookie = formatPlayerCookie(playerId, {
      cookieSecret: secret,
      nodeEnv: 'development',
    });
    const prodCookie = formatPlayerCookie(playerId, {
      cookieSecret: secret,
      nodeEnv: 'production',
    });

    assert.match(
      devCookie,
      new RegExp(
        `^${PLAYER_COOKIE_NAME}=${playerId}\\.[^;]+; HttpOnly; SameSite=Lax; Path=/; Max-Age=${PLAYER_COOKIE_MAX_AGE_SECONDS}$`,
      ),
    );
    assert.ok(!devCookie.includes('Secure'));
    assert.ok(prodCookie.endsWith('; Secure'));
  });

  it('reuses a valid cookie or issues a new signed cookie when missing/invalid', () => {
    const existingId = randomUUID();
    const existingToken = signPlayerId(existingId, secret);
    const issuedHeaders: Array<string> = [];
    const res = {
      append(field: string, value?: string | Array<string>) {
        if (field === 'Set-Cookie' && typeof value === 'string') {
          issuedHeaders.push(value);
        }
        return res;
      },
    };

    const config = { cookieSecret: secret, nodeEnv: 'development' };

    assert.equal(
      resolvePlayerId(
        { headers: { cookie: `${PLAYER_COOKIE_NAME}=${existingToken}` } },
        res,
        config,
      ),
      existingId,
    );
    assert.equal(issuedHeaders.length, 0);

    const freshId = resolvePlayerId({ headers: {} }, res, config);
    assert.equal(issuedHeaders.length, 1);
    const setCookie = issuedHeaders[0];
    assert.ok(setCookie);
    const pair = setCookie.split(';')[0];
    assert.ok(pair);
    assert.equal(getPlayerId({ headers: { cookie: pair } }, config), freshId);
  });
});
