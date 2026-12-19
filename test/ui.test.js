import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { EufyCloud } from '../src/cloud/index.js';
import {
  UiError,
  UiHandlers,
  asDataUrl,
  stepView,
} from '../src/homebridge-ui/handlers.js';
import { storePaths } from '../src/util/paths.js';

import { fakeGateway } from './fake-gateway.js';

const ACCOUNT = { email: 'a@b.c', password: 'pw', country: 'de' };
const SN = 'T8354ABCDEF01234';

/** A fake cloud whose state lives in a shared object, as the session file would. */
function fakeCloudClass({ captcha = false, twoFactor = false } = {}) {
  const shared = {
    loggedIn: false,
    pending: undefined,
    calls: [],
    /** @type {any[]} */ opts: [],
  };

  class FakeCloud {
    constructor(opts) {
      shared.opts.push(opts);
      this.opts = opts;
    }

    get loggedIn() {
      return shared.loggedIn;
    }

    get pending() {
      return shared.pending;
    }

    get pendingCaptchaId() {
      return shared.pending?.status === 'captcha'
        ? shared.pending.captchaId
        : undefined;
    }

    get pending2fa() {
      return shared.pending?.status === '2fa';
    }

    clearSession() {
      shared.calls.push('clearSession');
      shared.loggedIn = false;
      shared.pending = undefined;
    }

    async login() {
      shared.calls.push('login');

      if (captcha) {
        shared.pending = {
          status: 'captcha',
          captchaId: 'secret-id',
          image: 'AAAA',
        };

        return shared.pending;
      }

      return this.afterCaptcha();
    }

    afterCaptcha() {
      if (twoFactor) {
        shared.pending = { status: '2fa', method: 'email' };

        return shared.pending;
      }

      shared.pending = undefined;
      shared.loggedIn = true;

      return { status: 'ok' };
    }

    async solveCaptcha(id, answer) {
      shared.calls.push(`captcha:${id}:${answer}`);

      if (answer !== 'ABCD') {
        shared.pending = { ...shared.pending, retry: true };

        return shared.pending;
      }

      return this.afterCaptcha();
    }

    async submitVerifyCode(code) {
      shared.calls.push(`verify:${code}`);

      if (code !== '123456') throw new Error('wrong code');
      shared.pending = undefined;
      shared.loggedIn = true;

      return { status: 'ok' };
    }

    async listDevices() {
      shared.calls.push('listDevices');

      return [
        {
          sn: SN,
          name: 'Nursery',
          model: 'T8354',
          firmware: '1.0.0',
          p2pDid: 'SECRET-DID',
          params: { 1: '2' },
        },
      ];
    }
  }

  return { FakeCloud, shared };
}

function tempStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'eufy-ui-'));

  return {
    dir,
    paths: storePaths(dir),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('stepView never exposes captcha ids, and images become data URLs', () => {
  assert.equal(asDataUrl('AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(
    asDataUrl('data:image/jpeg;base64,BB'),
    'data:image/jpeg;base64,BB',
  );
  assert.deepEqual(
    stepView({ status: 'captcha', captchaId: 'x', image: 'AAAA' }),
    { status: 'captcha', image: 'data:image/png;base64,AAAA', retry: false },
  );
  assert.deepEqual(stepView({ status: '2fa', method: 'sms' }), {
    status: '2fa',
    method: 'sms',
  });
  assert.deepEqual(stepView({ status: 'ok', token: 't' }), { status: 'ok' });
  assert.equal(stepView(undefined), null);
});

test('sign-in with captcha then 2FA, each step on a fresh handler', async () => {
  const s = tempStorage();

  try {
    const { FakeCloud, shared } = fakeCloudClass({
      captcha: true,
      twoFactor: true,
    });
    const make = () => new UiHandlers({ storagePath: s.dir, Cloud: FakeCloud });

    assert.deepEqual(await make().status({}), {
      signedIn: false,
      pending: null,
      devices: [],
      at: null,
    });
    const r1 = await make().signIn(ACCOUNT);

    assert.deepEqual(r1, {
      status: 'captcha',
      image: 'data:image/png;base64,AAAA',
      retry: false,
    });
    assert.deepEqual(shared.calls, ['clearSession', 'login']);
    assert.equal(shared.opts[0].storePath, s.paths.session);
    assert.equal(shared.opts[0].country, 'DE');

    const st = await make().status(ACCOUNT);

    assert.equal(st.signedIn, false);
    assert.equal(st.pending.status, 'captcha');

    const wrong = await make().captcha({ ...ACCOUNT, answer: 'nope' });

    assert.equal(wrong.status, 'captcha');
    assert.equal(wrong.retry, true);
    const r2 = await make().captcha({ ...ACCOUNT, answer: ' ABCD ' });

    assert.deepEqual(r2, { status: '2fa', method: 'email' });
    await assert.rejects(
      make().verify({ ...ACCOUNT, code: '000' }),
      /wrong code/,
    );
    const r3 = await make().verify({ ...ACCOUNT, code: '123456' });

    assert.deepEqual(r3, { status: 'ok' });
    assert.equal((await make().status(ACCOUNT)).signedIn, true);

    // Signed in already: no new login.
    shared.calls.length = 0;
    assert.deepEqual(await make().signIn(ACCOUNT), { status: 'ok' });
    assert.deepEqual(shared.calls, []);
  } finally {
    s.done();
  }
});

test('sign-in steps reject missing input and expired steps', async () => {
  const s = tempStorage();

  try {
    const { FakeCloud } = fakeCloudClass();
    const h = new UiHandlers({ storagePath: s.dir, Cloud: FakeCloud });

    await assert.rejects(h.signIn({ email: 'a@b.c' }), UiError);
    await assert.rejects(h.captcha({ ...ACCOUNT, answer: '' }), /characters/);
    await assert.rejects(h.captcha({ ...ACCOUNT, answer: 'X' }), /expired/);
    await assert.rejects(h.verify({ ...ACCOUNT, code: '1' }), /expired/);
    await assert.rejects(h.events({ serial: '../../etc' }), /Unknown camera/);
  } finally {
    s.done();
  }
});

test('devices come from the snapshot, or the cloud without a password', async () => {
  const s = tempStorage();

  try {
    const { FakeCloud, shared } = fakeCloudClass();
    const h = new UiHandlers({ storagePath: s.dir, Cloud: FakeCloud });

    await assert.rejects(h.devices(ACCOUNT), /Not signed in/);
    await h.signIn(ACCOUNT);
    shared.opts.length = 0;
    const live = await h.devices(ACCOUNT);

    assert.equal(live.source, 'cloud');
    assert.deepEqual(live.devices, [
      {
        sn: SN,
        name: 'Nursery',
        model: 'T8354',
        firmware: '1.0.0',
        online: null,
        hasEvents: false,
      },
    ]);
    assert.equal(shared.opts[0].password, '');

    mkdirSync(s.paths.dir, { recursive: true });
    writeFileSync(
      s.paths.devices,
      JSON.stringify({
        at: 5,
        devices: [{ sn: SN, name: 'Nursery', model: 'T8354', online: true }],
      }),
    );
    writeFileSync(s.paths.events(SN), '{"source":"state"}\n');
    const snap = await h.devices(ACCOUNT);

    assert.equal(snap.source, 'snapshot');
    assert.equal(snap.at, 5);
    assert.equal(snap.devices[0].online, true);
    assert.equal(snap.devices[0].hasEvents, true);
    assert.equal(
      (await h.devices({ ...ACCOUNT, refresh: true })).source,
      'cloud',
    );

    const st = await h.status(ACCOUNT);

    assert.equal(st.devices.length, 1);
    assert.ok(!JSON.stringify(st).includes('SECRET'));

    await h.signOut(ACCOUNT);
    assert.equal((await h.status(ACCOUNT)).signedIn, false);
    assert.equal((await h.status(ACCOUNT)).devices.length, 0);
  } finally {
    s.done();
  }
});

test('events returns the last lines, reaching into the rotated file', async () => {
  const s = tempStorage();

  try {
    const { FakeCloud } = fakeCloudClass();
    const h = new UiHandlers({ storagePath: s.dir, Cloud: FakeCloud });
    const file = s.paths.events(SN);

    assert.deepEqual(await h.events({ serial: SN }), {
      exists: false,
      size: 0,
      total: 0,
      lines: [],
    });
    mkdirSync(s.paths.dir, { recursive: true });
    writeFileSync(`${file}.1`, '{"n":1}\n{"n":2}\n');
    writeFileSync(file, '{"n":3}\nnot json\n{"n":5}\n');
    const r = await h.events({ serial: SN, lines: 4 });

    assert.equal(r.exists, true);
    assert.equal(r.total, 5);
    assert.deepEqual(r.lines, [
      { n: 2 },
      { n: 3 },
      { raw: 'not json' },
      { n: 5 },
    ]);
    assert.equal((await h.events({ serial: SN, lines: 2 })).lines.length, 2);
  } finally {
    s.done();
  }
});

test('real cloud client: captcha and 2FA carry over between processes via the store', async () => {
  const s = tempStorage();

  try {
    const gw = fakeGateway({ captcha: true, twoFactor: true });

    class GatewayCloud extends EufyCloud {
      constructor(opts) {
        super({ ...opts, fetch: gw.fetch });
      }
    }

    const make = () =>
      new UiHandlers({ storagePath: s.dir, Cloud: GatewayCloud });
    const replies = [];

    replies.push(await make().signIn(ACCOUNT));
    assert.equal(replies[0].status, 'captcha');
    const stored = JSON.parse(readFileSync(s.paths.session, 'utf8'));

    assert.equal(stored.pendingCaptcha.captchaId, 'cap1');
    assert.ok(!JSON.stringify(stored).includes('a@b.c'));

    replies.push(await make().captcha({ ...ACCOUNT, answer: 'ABCD' }));
    assert.deepEqual(replies[1], { status: '2fa', method: 'email' });
    assert.ok(JSON.parse(readFileSync(s.paths.session, 'utf8')).pending2fa);

    replies.push(await make().verify({ ...ACCOUNT, code: '123456' }));
    assert.deepEqual(replies[2], { status: 'ok' });
    replies.push(await make().status(ACCOUNT));
    assert.equal(replies[3].signedIn, true);
    replies.push(await make().devices(ACCOUNT));
    assert.equal(replies[4].devices[0].sn, 'T8354TESTSERIAL0');

    // What the platform sees on its next look at the session file.
    const platformCloud = new GatewayCloud({
      email: ACCOUNT.email,
      password: ACCOUNT.password,
      country: 'DE',
      storePath: s.paths.session,
    });

    assert.equal(platformCloud.loggedIn, true);
    assert.equal(platformCloud.pending, undefined);

    const browser = JSON.stringify(replies);

    for (const secret of ['tok1', 'limited', 'cap1', '"pw"', 'shareKey'])
      assert.ok(!browser.includes(secret), secret);
  } finally {
    s.done();
  }
});
