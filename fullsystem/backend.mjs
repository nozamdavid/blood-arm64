// A private Ethernet segment with a few TCP endpoints. No IP forwarding.
// Shared verbatim by the board worker and Node.
const guest = 0x0a00020f,
  gateway = 0x0a000202,
  dns = 0x0a000203;
const guestMac = [2, 0, 0, 0, 0, 2],
  routerMac = [2, 0, 0, 0, 0, 1];
export const mirrors = new Map([
  ["dl-cdn.alpinelinux.org", ["/alpine/"]],
  ["deb.debian.org", ["/debian/", "/debian-security/"]],
  ["security.debian.org", ["/debian-security/"]],
]);
const enc = new TextEncoder(),
  dec = new TextDecoder();
const empty = new Uint8Array();
const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const u16 = (b, i) => (b[i] << 8) | b[i + 1];

function checksum(b, sum = 0) {
  for (let i = 0; i < b.length; i += 2) sum += u16(b, i);
  while (sum >>> 16) sum = (sum & 65535) + (sum >>> 16);
  return ~sum & 65535;
}

function ethernet(type, size) {
  const b = new Uint8Array(14 + size);
  b.set(guestMac);
  b.set(routerMac, 6);
  view(b).setUint16(12, type);
  return b;
}

function pseudo(ip, size) {
  return ip[9] + size + u16(ip, 12) + u16(ip, 14) + u16(ip, 16) + u16(ip, 18);
}

function answer(query, hosts) {
  if (query.length < 17 || query[2] & 0xf8 || u16(query, 4) !== 1) return;
  let p = 12;
  const labels = [];
  while (query[p]) {
    const n = query[p++];
    if (n > 63 || p + n >= query.length || p + n > 266) return;
    const label = dec.decode(query.subarray(p, p + n));
    if (!/^[a-z0-9_-]+$/i.test(label)) return;
    labels.push(label);
    p += n;
  }
  if (p + 5 > query.length || u16(query, p + 3) !== 1) return;
  const address = hosts.get(labels.join(".").toLowerCase());
  const found = address && u16(query, p + 1) === 1;
  const reply = new Uint8Array(p + 5 + (found ? 16 : 0));
  reply.set(query.subarray(0, p + 5));
  reply.set([0x80 | (query[2] & 1), address ? 0x80 : 0x83, 0, 1, 0, found ? 1 : 0, 0, 0, 0, 0], 2);
  if (found) {
    reply.set([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4], p + 5);
    view(reply).setUint32(p + 17, address);
  }
  return reply;
}

const FIN = 1,
  SYN = 2,
  RST = 4,
  PSH = 8,
  ACK = 16;

export function createNetwork({ origin, wake = () => {} } = {}) {
  const hosts = new Map([["vm.local", gateway]]);
  const remote = new Map();
  if (origin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
    for (const host of mirrors.keys()) {
      const ip = 0x0a000210 + remote.size;
      remote.set(ip, host);
      hosts.set(host, ip);
    }
  }
  const queue = [],
    flows = new Map();
  let closed = false,
    id = 0,
    sshPort = 49152;
  function emit(b) {
    if (closed || queue.length >= 256) return;
    queue.push(b);
    if (queue.length === 1) wake();
  }
  function sendIP(src, proto, body) {
    const b = ethernet(0x800, 20 + body.length);
    const ip = b.subarray(14);
    const v = view(ip);
    ip[0] = 0x45;
    v.setUint16(2, ip.length);
    v.setUint16(4, ++id);
    ip[8] = 64;
    ip[9] = proto;
    v.setUint32(12, src);
    v.setUint32(16, guest);
    v.setUint16(10, checksum(ip.subarray(0, 20)));
    ip.set(body, 20);
    const sum = checksum(body, proto === 1 ? 0 : pseudo(ip, body.length));
    v.setUint16(20 + (proto === 1 ? 2 : proto === 17 ? 6 : 16), sum || 65535);
    emit(b);
  }
  function send(frame) {
    if (closed || frame.length < 34 || frame.length > 1514 || !guestMac.every((x, i) => frame[i + 6] === x)) return;
    const ip = frame.subarray(14),
      v = view(ip);
    if (u16(frame, 12) === 0x806 && ip.length >= 28) {
      const dst = v.getUint32(24);
      if (
        v.getUint32(0) !== 0x10800 ||
        v.getUint32(4) !== 0x06040001 ||
        (dst !== gateway && dst !== dns && !remote.has(dst))
      )
        return;
      const b = ethernet(0x806, 28);
      b.set([0, 1, 8, 0, 6, 4, 0, 2, ...routerMac], 14);
      view(b).setUint32(28, dst);
      b.set(ip.subarray(8, 18), 32);
      emit(b);
      return;
    }
    const dst = v.getUint32(16),
      len = u16(ip, 2),
      proto = ip[9];
    if (
      u16(frame, 12) !== 0x800 ||
      ip[0] !== 0x45 ||
      v.getUint32(12) !== guest ||
      len < 28 ||
      len > ip.length ||
      u16(ip, 6) & 0x3fff ||
      checksum(ip.subarray(0, 20))
    )
      return;
    const b = ip.subarray(20, len);
    if (proto === 1 && (dst === gateway || dst === dns) && u16(b, 0) === 0x0800 && !checksum(b)) {
      const reply = new Uint8Array(b);
      reply.fill(0, 0, 4);
      sendIP(dst, 1, reply);
    } else if (
      proto === 17 &&
      dst === dns &&
      u16(b, 2) === 53 &&
      u16(b, 4) === b.length &&
      (!u16(b, 6) || !checksum(b, pseudo(ip, b.length)))
    ) {
      const data = answer(b.subarray(8), hosts);
      if (!data) return;
      const reply = new Uint8Array(8 + data.length);
      reply.set([0, 53, b[0], b[1]]);
      view(reply).setUint16(4, reply.length);
      reply.set(data, 8);
      sendIP(dst, 17, reply);
    } else if (proto === 6 && b.length >= 20 && !checksum(b, pseudo(ip, b.length))) {
      const offset = (b[12] >> 4) * 4;
      if (offset < 20 || offset > b.length) return;
      const port = u16(b, 2),
        client = u16(b, 0);
      const key = [dst, port, client].join("/");
      let flow = flows.get(key);
      if (
        !flow &&
        (b[13] & (SYN | ACK | RST | FIN)) === SYN &&
        flows.size < 16 &&
        ((dst === gateway && port === 80) || (remote.has(dst) && [80, 443].includes(port)))
      ) {
        flow = connect(dst, port, client);
      }
      flow?.input(b, b.subarray(offset));
    }
  }

  // In-order, unscaled TCP over a local link. Keep unacknowledged segments
  // for retransmission and pace stream reads against the guest's window.
  function connect(ip, port, client, socket) {
    const key = [ip, port, client].join("/");
    const controller = new AbortController();
    const pending = [];
    let seq = (Math.random() * 0xffffffff) >>> 0,
      next,
      window = 0;
    let active = false,
      finished = false,
      peerFin = false;
    let resume,
      retry,
      idle,
      retries = 0;
    function segment(flags, data = empty, start = seq) {
      const n = flags & SYN ? 24 : 20;
      const b = new Uint8Array(n + data.length),
        v = view(b);
      v.setUint16(0, port);
      v.setUint16(2, client);
      v.setUint32(4, start);
      v.setUint32(8, next ?? 0);
      b[12] = n << 2;
      b[13] = flags;
      v.setUint16(14, 32768);
      if (n === 24) b.set([2, 4, 5, 180], 20);
      b.set(data, n);
      sendIP(ip, 6, b);
    }
    function retransmit() {
      if (++retries > 6) return stop(true);
      const { flags, data, start } = pending[0];
      segment(flags, data, start);
      retry = setTimeout(retransmit, 1000);
    }
    function transmit(flags, data = empty) {
      segment(flags, data);
      const start = seq;
      seq = (seq + data.length + Number(!!(flags & (SYN | FIN)))) >>> 0;
      pending.push({ flags, data, start, end: seq });
      if (pending.length === 1) retry = setTimeout(retransmit, 1000);
    }
    function stop(reset = false) {
      if (controller.signal.aborted) return;
      if (reset) segment(RST | ACK);
      flows.delete(key);
      controller.abort();
      clearTimeout(retry);
      clearTimeout(idle);
      socket?.destroy();
      resume?.();
    }
    function touch() {
      clearTimeout(idle);
      idle = setTimeout(() => stop(true), socket && active ? 600000 : 90000);
    }
    async function output(stream) {
      try {
        for await (const chunk of stream) {
          for (let i = 0; i < chunk.length; ) {
            while (!active || window <= 0 || pending.length >= 24) {
              if (controller.signal.aborted) return;
              await new Promise((resolve) => {
                resume = resolve;
              });
            }
            if (controller.signal.aborted) return;
            const size = Math.min(1460, window, chunk.length - i);
            transmit(PSH | ACK, chunk.subarray(i, i + size));
            i += size;
            window -= size;
          }
        }
        if (!controller.signal.aborted) {
          finished = true;
          transmit(FIN | ACK);
        }
      } catch {
        stop(true);
      }
    }

    const relay = socket
      ? null
      : service(origin, remote.get(ip), port, controller.signal, output, () => stop(true));
    function input(b, data) {
      touch();
      const flags = b[13],
        v = view(b),
        start = v.getUint32(4),
        ack = v.getUint32(8);
      if (flags & RST) return stop();
      if (flags & SYN) {
        if (next !== undefined) return;
        next = (start + 1) >>> 0;
        if (!socket) return transmit(SYN | ACK);
        if (!(flags & ACK) || ack !== seq) return stop(true);
        segment(ACK);
      } else if (start !== next) {
        return segment(ACK);
      }
      if (!(flags & ACK) || ((ack - seq) | 0) > 0) return;
      if (!active && ack !== seq) return;
      active = true;
      while (pending.length && ((ack - pending[0].end) | 0) >= 0) {
        pending.shift();
        clearTimeout(retry);
        retries = 0;
        if (pending.length) retry = setTimeout(retransmit, 1000);
      }
      window = u16(b, 14) - ((seq - ack) >>> 0);
      resume?.();
      if (data.length || flags & FIN) {
        next = (next + data.length + (flags & FIN)) >>> 0;
        segment(ACK);
        if (data.length && !peerFin) {
          if (!socket) relay(data);
          else if (socket.writableLength > 262144) return stop(true);
          else socket.write(data);
        }
        if (flags & FIN) {
          peerFin = true;
          socket?.end();
        }
      }
      if (finished && peerFin && !pending.length) stop();
    }
    const flow = { input, stop };
    flows.set(key, flow);
    touch();
    if (socket) {
      socket.on("error", () => stop(true));
      transmit(SYN);
      output(socket);
    }
    return flow;
  }
  return {
    send,
    receive: () => queue.shift(),
    close() {
      closed = true;
      for (const flow of flows.values()) flow.stop();
      queue.length = 0;
    },
    acceptSSH(socket) {
      if (closed || flows.size >= 16) return socket.destroy();
      sshPort = sshPort === 65535 ? 49152 : sshPort + 1;
      connect(gateway, sshPort, 22, socket);
    },
  };
}

function header(status, length) {
  return enc.encode(
    `HTTP/1.1 ${status} Response\r\nConnection: close\r\n` +
      (length == null ? "" : `Content-Length: ${length}\r\n`) +
      "\r\n",
  );
}

// Loopback transport. One streaming response per connection, independent
// ordered writes for subsequent TLS records. Never pass guest HTTP headers.
function service(origin, host, port, signal, output, fail) {
  let first = empty,
    started = false,
    queued = 0,
    writes = Promise.resolve();
  const id = host && port === 443 ? crypto.randomUUID() : null;
  async function post(route, body) {
    const res = await fetch(origin + "/_blood/net/" + route, {
      method: "POST",
      headers: { "X-Blood-Network": "1", Origin: origin },
      body,
      signal,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
    });
    if (!res.ok) throw Error("relay refused");
    return res;
  }
  async function* http(request) {
    const match = /^(GET|HEAD) (\/[^\s]*) HTTP\/1\.[01]\r\n/.exec(request);
    if (!match) return yield header(400, 0);
    if (!host) {
      const body = enc.encode("Blood ARM64 network ready\n");
      yield header(200, body.length);
      if (match[1] === "GET") yield body;
      return;
    }
    let res;
    try {
      res = await post("http/" + host, JSON.stringify(match.slice(1)));
    } catch {
      return yield header(502, 0);
    }
    yield header(Number(res.headers.get("X-Upstream-Status")) || 502, res.headers.get("X-Upstream-Length"));
    if (match[1] === "GET" && res.body) yield* res.body;
  }
  return (data) => {
    if (!started) {
      if (first.length + data.length > 32768) return fail();
      const bytes = new Uint8Array(first.length + data.length);
      bytes.set(first);
      bytes.set(data, first.length);
      first = bytes;
      if (port === 80) {
        const request = dec.decode(first);
        if (!request.includes("\r\n\r\n")) return;
        started = true;
        output(http(request));
        return;
      }
      if (first.length < 5 || first.length < 5 + u16(first, 3)) return;
      started = true;
      writes = post("tls/" + host + "/" + id, first)
        .then((res) => {
          output(res.body);
        })
        .catch(fail);
    } else if (port === 443) {
      queued += data.length;
      if (queued > 262144) return fail();
      const payload = new Uint8Array(data);
      writes = writes
        .then(() => post("write/" + id, payload))
        .then(() => {
          queued -= payload.length;
        })
        .catch(fail);
    }
  };
}
