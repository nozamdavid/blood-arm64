// Synchronous, coherent split-ring DMA. The register file lives in virtio.blood.
// Per device: ID, config, status, ISR, selectors/features, then at +16 and +24
// a queue's size, ready, descriptor/available/used GPAs and private 16-bit cursor.
const BLOCK = 768, NET = 896;
const RAM = 0x40000000n;
const badRing = Symbol("bad virtqueue");

function check(ok) {
  if (!ok) throw badRing;
}

function interrupt(s, device, cause) {
  s[device + 3] |= cause;
  s[176] |= device === BLOCK ? 1n << 34n : 1n << 35n;
}

// Check addresses before narrowing them. Keep all queue metadata disjoint
// from the payload, and validate the entire chain before exposing it to I/O.
function drain(s, ram, device, index, handle) {
  const q = device + 16 + index * 8;
  if (s[device + 2] !== 15n || !s[q + 1]) return;
  const view = new DataView(ram.buffer, ram.byteOffset, ram.byteLength);
  const size = Number(s[q]);
  check(size > 0 && size <= 128 && !(size & (size - 1)));
  const ranges = [];
  function region(pa, length, alignment, readOnly = false) {
    const start = pa - RAM;
    check(start >= 0n && start <= BigInt(ram.length - length));
    const offset = Number(start);
    check(offset % alignment === 0);
    // Linux may scatter the same read-only zero page into a write many times.
    // Metadata and device-writable ranges still require exclusive ownership.
    for (const [lo, hi, shared] of ranges) {
      check((readOnly && shared) || offset >= hi || offset + length <= lo);
    }
    ranges.push([offset, offset + length, readOnly]);
    return offset;
  }
  const desc = region(s[q + 2], 16 * size, 16);
  const avail = region(s[q + 3], 4 + 2 * size, 2);
  const used = region(s[q + 4], 4 + 8 * size, 4);
  let cursor = Number(s[q + 5]);
  const count = (view.getUint16(avail + 2, true) - cursor) & 65535;
  check(count <= size);
  if (!count) return;
  const seen = new Uint8Array(size);
  for (let i = 0; i < count; i++) {
    const slot = cursor % size;
    const head = view.getUint16(avail + 4 + slot * 2, true);
    let id = head;
    const read = [], write = [];
    let readable = 0, writable = 0;
    ranges.length = 3;
    while (true) {
      check(id < size && !seen[id]);
      seen[id] = 1;
      const d = desc + id * 16;
      const flags = view.getUint16(d + 12, true);
      const length = view.getUint32(d + 8, true);
      check(length && !(flags & ~3)); // No indirect descriptors negotiated.
      const offset = region(view.getBigUint64(d, true), length, 1, !(flags & 2));
      const bytes = ram.subarray(offset, offset + length);
      if (flags & 2) {
        write.push(bytes);
        writable += length;
      } else {
        check(!writable);
        read.push(bytes);
        readable += length;
      }
      if (!(flags & 1)) break;
      id = view.getUint16(d + 14, true);
    }
    const length = handle({ read, write, readable, writable });
    if (length === undefined) break; // No received frame. Keep the buffer posted.
    view.setUint32(used + 4 + slot * 8, head, true);
    view.setUint32(used + 8 + slot * 8, length, true);
    cursor = (cursor + 1) & 65535;
    s[q + 5] = BigInt(cursor);
    view.setUint16(used + 2, cursor, true);
    if (!(view.getUint16(avail, true) & 1)) interrupt(s, device, 1n);
  }
}

// Headers and payloads may span arbitrary descriptor boundaries.
function transfer(parts, skip, bytes, toGuest) {
  let pos = 0;
  for (const part of parts) {
    if (skip >= part.length) {
      skip -= part.length;
      continue;
    }
    const n = Math.min(part.length - skip, bytes.length - pos);
    if (toGuest) part.set(bytes.subarray(pos, pos + n), skip);
    else bytes.set(part.subarray(skip, skip + n), pos);
    pos += n;
    if (pos === bytes.length) break;
    skip = 0;
  }
}

const serial = new Uint8Array(20);
serial.set(new TextEncoder().encode("blood-arm64"));
const netHeader = 12; // VERSION_1, no offloads or merged receive buffers
const maxFrame = 1518; // Ethernet + one VLAN tag + 1500 bytes, no FCS

export function createDevices({ disk, onDirty, network } = {}) {
  if (disk !== undefined && (!(disk instanceof Uint8Array) || !disk.length || disk.length % 512)) {
    throw TypeError("Virtio disk must contain whole 512-byte sectors");
  }
  if (onDirty !== undefined && typeof onDirty !== "function") {
    throw TypeError("Virtio onDirty must be a function");
  }
  if (network !== undefined && (typeof network?.send !== "function" || typeof network?.receive !== "function")) {
    throw TypeError("Virtio network requires send and receive");
  }

  function block({ read, write, readable, writable }) {
    check(readable >= 16 && writable >= 1);
    const header = new Uint8Array(16);
    transfer(read, 0, header, false);
    const view = new DataView(header.buffer);
    const type = view.getUint32(0, true);
    const start = view.getBigUint64(8, true) * 512n;
    let status = 0;
    if (type === 0 || type === 1) {
      const length = type === 0 ? writable - 1 : readable - 16;
      if ((type === 0 ? readable !== 16 : writable !== 1) || !length || length % 512 ||
          start > BigInt(disk.length - length)) {
        status = 1; // IOERR
      } else {
        const offset = Number(start);
        const data = disk.subarray(offset, offset + length);
        if (type === 0) transfer(write, 0, data, true);
        else {
          transfer(read, 16, data, false);
          onDirty?.(offset, length);
        }
      }
    } else if (type === 8 && readable === 16 && writable === 21) {
      transfer(write, 0, serial, true);
    } else if (type !== 4 || readable !== 16 || writable !== 1) {
      status = 2; // UNSUPP. FLUSH is a no-op on the write-through byte array.
    }
    const tail = write.at(-1);
    tail[tail.length - 1] = status;
    return writable;
  }

  function transmit({ read, readable, writable }) {
    check(!writable && readable >= netHeader + 14 && readable <= netHeader + maxFrame);
    // No checksum or segmentation offloads are negotiated.
    check(read[0][0] === 0 && (read[0][1] ?? read[1][0]) === 0);
    const frame = new Uint8Array(readable - netHeader);
    transfer(read, netHeader, frame, false);
    network.send(frame);
    return 0;
  }

  function receive({ write, readable, writable }) {
    check(!readable && writable >= netHeader + 14);
    const frame = network.receive();
    if (frame === undefined) return;
    if (!(frame instanceof Uint8Array) || frame.length < 14 || frame.length > maxFrame) return;
    check(writable >= netHeader + frame.length);
    const packet = new Uint8Array(netHeader + frame.length);
    packet.set(frame, netHeader);
    transfer(write, 0, packet, true);
    return packet.length;
  }

  return {
    attach(s) {
      if (s.length < 1024) throw RangeError("Virtio requires at least 1024 board slots");
      s[BLOCK] = disk ? 2n : 0n;
      s[BLOCK + 1] = disk ? BigInt(disk.length / 512) : 0n;
      s[NET] = network ? 1n : 0n;
      s[NET + 1] = 0x020000000002n;
    },
    service(s, ram) {
      s[175] = 0n;
      for (const device of [BLOCK, NET]) {
        if (!s[device]) continue;
        try {
          if (device === BLOCK) drain(s, ram, BLOCK, 0, block);
          else {
            drain(s, ram, NET, 1, transmit);
            drain(s, ram, NET, 0, receive);
          }
        } catch (error) {
          if (error !== badRing) throw error;
          s[device + 2] |= 64n; // DEVICE_NEEDS_RESET and configuration change
          interrupt(s, device, 2n);
        }
      }
    },
  };
}
