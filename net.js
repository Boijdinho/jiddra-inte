// Encrypted room transport over public MQTT brokers. The brokers only ever see a hashed topic and ciphertext.
const BROKERS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt'];
const MAX_BYTES = 64 * 1024;
const IV_BYTES = 12;
const utf8 = new TextEncoder();

const toBase64Url = bytes =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromBase64Url = s =>
  Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

export const createRoomKey = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)));

/** Derives the topic and the seal/open functions of a room. open() throws on anything not sealed for this room. */
export async function roomCipher(key) {
  const raw = fromBase64Url(key);
  if (raw.length !== 16) throw new Error('Invalid room key');
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array([...utf8.encode('jiddrainte topic v2:'), ...raw]));
  const topic = 'jiddrainte/' + toBase64Url(new Uint8Array(hash));
  const aes = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8.encode('jiddrainte aes-gcm v2') },
    await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']),
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const params = iv => ({ name: 'AES-GCM', iv, additionalData: utf8.encode(topic) });
  return {
    topic,
    async seal(doc) {
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const body = new Uint8Array(await crypto.subtle.encrypt(params(iv), aes, utf8.encode(JSON.stringify(doc))));
      const out = new Uint8Array(IV_BYTES + body.length);
      out.set(iv);
      out.set(body, IV_BYTES);
      return out;
    },
    async open(bytes) {
      if (bytes.length > MAX_BYTES) throw new Error('Too large');
      const data = new Uint8Array(bytes); // plain copy: mqtt hands out Buffers
      const plain = await crypto.subtle.decrypt(params(data.subarray(0, IV_BYTES)), aes, data.subarray(IV_BYTES));
      return JSON.parse(new TextDecoder().decode(plain));
    },
  };
}

export async function connect({ key, onDoc, onStatus, brokers = BROKERS }) {
  const mqtt = globalThis.mqtt;
  const { topic, seal, open } = await roomCipher(key);
  let closed = false, status, last = null;

  const links = brokers.map(url => {
    const link = { up: false, failed: false };
    link.client = mqtt.connect(url, {
      clientId: 'ji' + createRoomKey(), clean: true, keepalive: 20,
      connectTimeout: 10000, reconnectPeriod: 2000, queueQoSZero: false, resubscribe: false,
    });
    link.client.on('connect', () => link.client.subscribe(topic, { qos: 0 }, err => {
      link.up = !err;
      link.failed = !!err;
      report();
      if (last) publish(last, [link]); // this broker may be the only one the peer can reach
    }));
    link.client.on('close', () => { link.up = false; link.failed = true; report(); });
    link.client.on('error', () => {}); // the client retries by itself
    link.client.on('message', async (_topic, bytes) => {
      let doc;
      try { doc = await open(bytes); } catch { return; }
      if (!closed && doc && typeof doc === 'object') onDoc(doc);
    });
    return link;
  });

  function report() {
    const next = links.some(l => l.up) ? 'online' : links.every(l => l.failed) ? 'offline' : 'connecting';
    if (closed || next === status) return;
    onStatus(status = next);
  }

  async function publish(doc, targets = links) {
    const bytes = await seal(doc);
    if (closed || bytes.length > MAX_BYTES) return;
    for (const l of targets) if (l.up) l.client.publish(topic, bytes, { qos: 0, retain: false });
  }

  report();
  return {
    send(doc) { publish(last = structuredClone(doc)); },
    close() { closed = true; for (const l of links) l.client.end(true); },
  };
}
