// Shared by cloud.test.js and ui.test.js: an in-process stand-in for the eufy gateway.
import assert from 'node:assert/strict';
import { createECDH } from 'node:crypto';

import {
  EUFY_MEGA_LOCAL_KEY_HEX,
  decryptBody,
  encryptBody,
  gtoken,
  signRequest,
  unwrapPublicKey,
  wrapPublicKey,
} from '../src/cloud/crypto.js';

/** A fake mega gateway implementing estimate_domain, key exchange, login and a few data calls. */
export function fakeGateway({ twoFactor = false, captcha = false } = {}) {
  const keys = new Map(); // keyIdent -> shareKey
  const calls = [];
  const state = {
    tokenValid: true,
    twoFactorDone: !twoFactor,
    captchaDone: !captcha,
  };
  const reply = (status, obj) => ({
    status,
    text: async () => JSON.stringify(obj),
  });
  const fetch = async (url, init) => {
    const u = new URL(url);

    calls.push(u.pathname);
    const h = init.headers;

    if (u.pathname === '/passport/estimate_domain')
      return reply(200, { code: 0, data: { domain: 'mega-eu-pr.eufy.com' } });

    if (u.pathname === '/openapi/oauth/key/exchange') {
      const body = JSON.parse(init.body);
      const pub = unwrapPublicKey(
        body.client_public_key,
        Buffer.from(EUFY_MEGA_LOCAL_KEY_HEX, 'hex'),
      );
      const s = createECDH('prime256v1');

      s.generateKeys();
      keys.set(
        h['x-key-ident'],
        s.computeSecret(Buffer.from(pub, 'hex')).toString('hex').slice(0, 32),
      );

      return reply(200, {
        code: 0,
        data: {
          server_public_key: wrapPublicKey(
            s.getPublicKey('hex', 'uncompressed'),
          ),
        },
      });
    }

    const share = keys.get(h['x-key-ident']);

    if (!share) return reply(463, { code: 4404, msg: 'get identity error' });
    assert.equal(
      h['x-signature'],
      signRequest(share, h['x-request-ts'], h['x-request-once'], init.body),
    );
    const req = JSON.parse(decryptBody(init.body, share).toString('utf8'));
    const ok = (data) =>
      reply(200, { code: 0, data: encryptBody(JSON.stringify(data), share) });

    if (u.pathname === '/passport/login') {
      assert.ok(req.password && req.client_secret_info.public_key);

      if (!state.captchaDone) {
        if (req.captcha_id === 'cap1' && req.answer === 'ABCD')
          state.captchaDone = true;
        else return reply(200, { code: 100032, msg: 'need captcha' });
      }

      if (!state.twoFactorDone && req.verify_code !== '123456') {
        return ok({
          user_id: 'u1',
          auth_token: 'limited',
          fa_info: { info: 'need' },
        });
      }

      state.twoFactorDone = true;
      state.tokenValid = true;

      return ok({
        user_id: 'u1',
        auth_token: 'tok1',
        token_expires_at: Math.floor(Date.now() / 1000) + 86400,
      });
    }

    if (u.pathname === '/passport/generate/captcha')
      return ok({ captcha_id: 'cap1', item: 'data:image/png;base64,AAAA' });

    if (u.pathname === '/app/sendmsg/verify_code') return ok({});
    assert.equal(h.gtoken, gtoken('u1'));

    if (!state.tokenValid || h['x-auth-token'] !== 'tok1')
      return reply(401, { code: 26084, msg: 'kicked out' });
    assert.ok(u.host.startsWith('app-'), u.host);

    if (u.pathname === '/app/house/get_house_list')
      return ok({ house_infos: [{ house_id: 'h1' }] });

    if (u.pathname === '/app/house/get_devs_list') {
      return ok({
        devices: [
          {
            device_sn: 'T8354TESTSERIAL0',
            parent_sn: 'T8354TESTSERIAL0',
            device_model: 'T8354',
            device_type: 86,
            device_name: 'Cam',
            p2p_did: 'TEST-000000-ABCDEF',
            app_conn: 'XYZ',
            category: 'eufy_mega',
            params: [{ param_type: 1035, param_value: '1' }],
          },
        ],
      });
    }

    if (u.pathname === '/app/devicerelation/get_dsk_keys') {
      assert.deepEqual(req.station_sns, ['T8354TESTSERIAL0']);

      return ok({
        device_dsks: [
          { device_sn: 'T8354TESTSERIAL0', dsk_key: 'DSKKEY', expiration: 99 },
        ],
      });
    }

    return reply(404, { code: 404, msg: 'nope' });
  };

  return { fetch, calls, state };
}
