// Portions ported from @mega-yfue/eufy-sdk (Apache-2.0). See NOTICE.
//
// Discovery for P2PSession: LAN broadcast + unicast LOCAL_LOOKUP, cloud lookup (LOOKUP_WITH_KEY with
// the DSK key from 7 punch sockets) and the relay handshake fallback. Functions take the session.

import dgram from 'node:dgram';

import {
  Req,
  Res,
  LOCAL_LOOKUP_PORT,
  messageType,
  decodeP2PCloudIPs,
  freshestLanIp,
  isPrivateIpv4,
  buildLocalLookupPayload,
  buildCheckCamPayload,
  buildLookupWithKeyPayload,
  buildLookupWithKey2Payload,
  buildRelayRequestPayload,
  parseRelayList,
  parseRelayPortAck,
} from './codec.js';

/** @typedef {import('./index.js').P2PSession} P2PSession */
/** @typedef {import('./codec.js').Address} Address */
/**
 * @typedef {object} RelayState
 * @property {'list'|'hello'|'port'|'request'} step
 * @property {Address[]} relays
 * @property {Address} [via]
 * @property {number} [mark]
 */
/** @typedef {{ key: string, addresses: Address[] }} CloudLookup */

const RELAY_AFTER_ACKED_ROUNDS = 24;
const PUNCH_PROBE_SOCKETS = 7;

export const RECEIVE_BUFFER_BYTES = 4 * 1024 * 1024;

const BROADCAST_HOST = '255.255.255.255';

/**
 * @param {any} station
 * @param {string} [override]
 */
export function resolveLanIp(station, override) {
  if (override) return override;
  const p = station?.params;

  if (p && !Array.isArray(p) && typeof p === 'object') {
    const v = p['1176'] ?? p[1176];

    if (typeof v === 'string' && isPrivateIpv4(v)) return v;
  }

  return freshestLanIp(station);
}

/** @type {Promise<string|undefined>|undefined} */
let localIpPromise;

/** Local outbound IPv4 via a connected (silent) UDP socket; cached only on success. */
export function detectLocalIp() {
  if (!localIpPromise) {
    localIpPromise = new Promise((resolve) => {
      const probe = dgram.createSocket('udp4');
      let settled = false;
      /** @param {string|undefined} r */
      const finish = (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          probe.close();
        } catch {
          /* closed */
        }

        resolve(r);
      };
      const timer = setTimeout(() => finish(undefined), 2000);

      probe.once('error', () => finish(undefined));
      try {
        probe.connect(53, '8.8.8.8', () => {
          try {
            finish(probe.address().address);
          } catch {
            finish(undefined);
          }
        });
      } catch {
        finish(undefined);
      }
    }).then((r) => {
      if (r === undefined) localIpPromise = undefined;

      return r;
    });
  }

  return localIpPromise;
}

/** @param {any} sock */
export function closeQuietly(sock) {
  try {
    sock?.close();
  } catch {
    /* closed */
  }
}

/**
 * Bind the main socket, enable broadcast and enlarge its receive buffer (both best effort).
 * @param {any} socket
 * @returns {Promise<void>}
 */
export function bindMainSocket(socket) {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(() => {
      socket.off('error', reject);
      try {
        socket.setBroadcast(true);
      } catch {
        /* broadcast not permitted */
      }

      try {
        socket.setRecvBufferSize?.(RECEIVE_BUFFER_BYTES);
      } catch {
        /* best effort */
      }

      resolve(undefined);
    });
  });
}

/**
 * Human-readable list of the lookup paths a connect attempt uses.
 * @param {P2PSession} s
 */
export function describeLookupPaths(s) {
  const paths = [];

  if (s.lanIp) paths.push(`LAN unicast ${s.lanIp}`);

  if (s.broadcast) paths.push('LAN broadcast');

  if (s.lanOnly) paths.push('no cloud (LAN only)');
  else if (s.preferLan && (s.lanIp || s.broadcast))
    paths.push(`cloud after ${s.timing.lanGraceMs} ms`);
  else paths.push('cloud');

  return paths.join(', ');
}

/**
 * Where a timed-out connect got to, for the timeout error.
 * @param {P2PSession} s
 */
export function connectProgress(s) {
  if (!s.cloudLookup)
    return s.lanOnly
      ? 'LAN only'
      : 'no cloud lookup (missing dsk_key / app_conn)';
  const r = s.lastReqAckResult;
  let reqAck = '';

  if (r === 0) reqAck = ', lookup server accepted the request';
  else if (r !== undefined)
    reqAck = `, lookup server answered ${r} (device not registered online?)`;

  return `cloud lookup on${reqAck}, relay: ${s.relay?.step ?? 'not started'}`;
}

/**
 * DSK key from the station record, else from the cloud.
 * @param {P2PSession} s
 * @returns {Promise<string|undefined>}
 */
async function resolveDskKey(s) {
  const st = s.station;
  let key = st.dsk_key;

  if (!key && s.cloud?.getDskKeys) {
    try {
      key = (
        await s.cloud.getDskKeys([{ sn: s.stationSn, category: st.category }])
      )?.[s.stationSn]?.dskKey;
    } catch (e) {
      s.log.debug(
        `${s.tag} get_dsk_keys failed: ${/** @type {Error} */ (e).message}`,
      );
    }
  }

  return key;
}

/**
 * Open one punch probe socket; kept only while the connect attempt is still current.
 * @param {P2PSession} s
 * @param {number} gen
 */
async function openProbeSocket(s, gen) {
  const probe = s.socketFactory();

  probe.on('error', () => {});
  probe.on('message', (/** @type {Buffer} */ m, /** @type {any} */ r) =>
    s._onMessage(m, r, probe),
  );
  await new Promise((res) => {
    try {
      probe.bind(() => res(undefined));
    } catch {
      res(undefined);
    }
  });

  if (s._isStale(gen)) {
    closeQuietly(probe);

    return;
  }

  s.probeSockets.push(probe);
}

/**
 * @param {P2PSession} s
 * @param {number} gen
 */
export async function startCloudLookup(s, gen) {
  const key = await resolveDskKey(s);
  const st = s.station;
  const conn = st.app_conn || st.p2p_conn;
  const addresses = conn ? decodeP2PCloudIPs(conn) : [];

  if (!key || !addresses.length) {
    s.log.debug(
      `${s.tag} cloud lookup unavailable (${key ? 'no app_conn' : 'no dsk_key'})`,
    );

    return;
  }

  if (s._isStale(gen)) return;
  void detectLocalIp().then((h) => {
    if (h && gen === s.generation) s.selfHost = h;
  });
  await Promise.all(
    Array.from({ length: PUNCH_PROBE_SOCKETS }, () => openProbeSocket(s, gen)),
  );

  if (s._isStale(gen)) return;
  s.cloudLookup = { key, addresses };
  s.log.debug(
    `${s.tag} lookup path: cloud via ${addresses.length} servers from ${s.probeSockets.length + 1} sockets`,
  );
  s._sendLookups();
}

/** @param {P2PSession} s */
function sendLocalLookups(s) {
  const local = buildLocalLookupPayload();

  if (s.broadcast && !s._broadcastFailed)
    s._send(
      { host: BROADCAST_HOST, port: LOCAL_LOOKUP_PORT },
      Req.LOCAL_LOOKUP,
      local,
    );

  if (s.lanIp)
    s._send(
      { host: s.lanIp, port: LOCAL_LOOKUP_PORT },
      Req.LOCAL_LOOKUP,
      local,
    );
}

/**
 * @param {P2PSession} s
 * @param {any} sock
 * @param {CloudLookup} lookup
 */
function sendCloudLookup(s, sock, lookup) {
  let port = 0;

  try {
    port = sock.address().port;
  } catch {
    return;
  }

  const selfHost = s.selfHost;
  const payload = selfHost
    ? buildLookupWithKeyPayload(s.did, selfHost, port, lookup.key)
    : buildLookupWithKey2Payload(s.did, lookup.key);
  const type = selfHost ? Req.LOOKUP_WITH_KEY : Req.LOOKUP_WITH_KEY2;

  for (const a of lookup.addresses) s._send(a, type, payload, sock);
}

/** One lookup round: LAN, cloud (every socket), relay. @param {P2PSession} s */
export function sendLookups(s) {
  if (s._connected || !s.socket) return;
  sendLocalLookups(s);
  const lookup = s.cloudLookup;

  if (!lookup) return;
  for (const sock of [s.socket, ...s.probeSockets])
    sendCloudLookup(s, sock, lookup);

  if (
    s.ackedRounds !== undefined &&
    !s.relay &&
    ++s.ackedRounds > RELAY_AFTER_ACKED_ROUNDS
  ) {
    s.relay = { step: 'list', relays: [] };
    s.log.debug(
      `${s.tag} lookup path: relay (no punch after ${RELAY_AFTER_ACKED_ROUNDS} acked rounds)`,
    );
  }

  sendRelay(s);
}

/**
 * Per relay step: what to (re)send.
 * @type {Record<RelayState['step'], (s: P2PSession, relay: RelayState, lookup: CloudLookup) => void>}
 */
const RELAY_STEP_SENDERS = {
  list: (s, _relay, lookup) => {
    const p = buildLookupWithKey2Payload(s.did, lookup.key);

    for (const a of lookup.addresses) s._send(a, Req.LOOKUP_WITH_KEY2, p);
  },
  hello: (s, relay) => {
    for (const a of relay.relays) s._send(a, Req.RLY_HELLO);
  },
  port: (s, relay) => {
    if (relay.via) s._send(relay.via, Req.RLY_PORT);
  },
  request: (s, relay, lookup) => {
    if (!relay.via || relay.mark === undefined) return;
    const p = buildRelayRequestPayload(s.did, relay.via, relay.mark);

    for (const a of lookup.addresses) s._send(a, Req.RLY_REQ, p);
  },
};

/** @param {P2PSession} s */
export function sendRelay(s) {
  const relay = s.relay;
  const lookup = s.cloudLookup;

  if (!relay || !lookup || s._connected) return;
  RELAY_STEP_SENDERS[relay.step](s, relay, lookup);
}

/** @param {Address[]} list @param {string} host @param {number} port */
const listed = (list, host, port) =>
  list.some((k) => k.host === host && k.port === port);

/**
 * Relay replies; each returns true when the relay state advanced (or was refreshed).
 * @type {Map<number, (relay: RelayState, msg: Buffer, rinfo: {address: string, port: number}) => boolean>}
 */
const RELAY_REPLY_HANDLERS = new Map([
  [
    Res.LIST_REQ_ACK,
    (relay, msg) => {
      if (relay.step !== 'list' && relay.step !== 'hello') return false;
      for (const r of parseRelayList(msg))
        if (!listed(relay.relays, r.host, r.port)) relay.relays.push(r);

      if (relay.relays.length) relay.step = 'hello';

      return true;
    },
  ],
  [
    Res.RLY_HELLO_ACK,
    (relay, _msg, rinfo) => {
      if (
        relay.step !== 'hello' ||
        !listed(relay.relays, rinfo.address, rinfo.port)
      )
        return false;
      relay.via = { host: rinfo.address, port: rinfo.port };
      relay.step = 'port';

      return true;
    },
  ],
  [
    Res.RLY_PORT_ACK,
    (relay, msg) => {
      const ack = parseRelayPortAck(msg);

      if (relay.step !== 'port' || !relay.via || !ack) return false;
      relay.via = { host: relay.via.host, port: ack.port };
      relay.mark = ack.mark;
      relay.step = 'request';

      return true;
    },
  ],
]);

/**
 * @param {P2PSession} s
 * @param {Buffer} msg
 * @param {{address: string, port: number}} rinfo
 */
export function onRelayMessage(s, msg, rinfo) {
  const relay = s.relay;

  if (!relay || s._connected) return;
  const handler = RELAY_REPLY_HANDLERS.get(messageType(msg));

  if (!handler?.(relay, msg, rinfo)) return;
  s.log.debug(`${s.tag} relay -> ${relay.step}`);
  sendRelay(s);
}

/**
 * Punch the address the device answered from (and its ±3 neighbours).
 * @param {P2PSession} s
 * @param {Address} addr
 * @param {any} socket
 */
export function beginCheckCam(s, addr, socket) {
  const p = buildCheckCamPayload(s.did);

  s._send(addr, Req.CHECK_CAM, p, socket);
  for (let port = addr.port - 3; port <= addr.port + 3; port++)
    if (port !== addr.port && port > 0 && port < 65536)
      s._send({ host: addr.host, port }, Req.CHECK_CAM, p, socket);
}
