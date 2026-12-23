# Virtio on the full-system board

[Blood](virtio.blood) implements two 4 KiB virtio-mmio version 2 windows.
The [JavaScript host](virtio.mjs) walks the split queues in guest RAM.
Both devices use coherent DMA and level-triggered interrupts.

| Device | Physical address | SPI | GIC ID | Queue indices |
| --- | --- | --- | --- | --- |
| Block | `0x0a000000` | 2 | 34 | 0 requests |
| Ethernet | `0x0a001000` | 3 | 35 | 0 receive, 1 transmit |

## Attach a disk or network

Pass either or both backends to `createDevices`. An omitted backend reports
device ID zero. A disk is a mutable, nonempty Uint8Array with a length
divisible by 512. The example assumes an existing disk image in `disk`.

```js
import { createBoard } from "./host.mjs";
import { createDevices } from "./virtio.mjs";

const dirty = [], incoming = [], outgoing = [];
const devices = createDevices({
  disk,
  onDirty(offset, length) { dirty.push({ offset, length }); },
  network: {
    send(frame) { outgoing.push(frame); },
    receive() { return incoming.shift(); },
  },
});
const board = await createBoard({ wasm, image, dtb, initramfs, devices });
```

- The guest sees `/dev/vda`. Writes update the array before the optional
  `onDirty` callback runs. Offsets and lengths are in bytes. The device has
  no write cache. The caller must persist the resulting bytes and finish
  any asynchronous saves before closing the host. A guest sync alone cannot
  guarantee a durable save to host storage.
- The guest sees `eth0` with MAC `02:00:00:00:00:02`. The two synchronous
  callbacks exchange raw Ethernet Uint8Arrays, 14 to 1518 bytes without FCS.
  The transport removes or supplies the 12-byte modern virtio-net header.
  `send` receives an independent copy. Return `undefined` from `receive`
  when empty. Queue asynchronous replies for the next `board.run()`.
- Keep the disk separate from guest RAM. For a snapshot, save matching
  disk contents alongside the board state and RAM. Packet queues and live
  connections belong to the network backend.

## Transport details

The board holds the block register file at slots 768–895 and Ethernet at
896–1023. A queue notification sets slot 175 and returns status 9. The host
services pending work there and at the start of each run, so incoming
traffic can arrive without another guest notification. The ISR drives
the corresponding level in slot 176 until the driver acknowledges it.

The devices offer VERSION_1 plus SEG_MAX for block or MAC for Ethernet.
Each queue accepts up to 128 direct descriptors. The implementation uses
little-endian fields, 64-bit guest physical addresses and wrapping 16-bit
indices. It supports interrupt suppression through the available ring flags.
It omits legacy and packed queues, indirect descriptors, event indices,
checksum and segmentation offloads, and merged receive buffers.

The host checks ring sizes, alignment, RAM bounds, descriptor indices,
chains, buffer direction and overlap within each chain before performing
its I/O. Read-only data may alias other read-only data, as when ext4
submits the same zero page repeatedly. Malformed rings set DEVICE_NEEDS_RESET and raise a configuration
interrupt. A request past disk capacity completes with IOERR. Unsupported
block operations return UNSUPP. A device reset clears negotiated features,
queues, cursors and interrupt state while retaining backing data.

## Verification

Run the following from the repository root. The boot checks require the
[board build](build.sh) and `mkfs.ext4` from e2fsprogs. Set `BOARD_WASM`
to substitute a locally built module.

```sh
blood test fullsystem
blood test --release fullsystem
node fullsystem/virtio-test.mjs
node fullsystem/virtio-test.mjs --boot
node fullsystem/virtio-test.mjs --boot --smp
```

The [register tests](virtio_tests.blood) cover probing, configuration,
feature negotiation, queue selection, notifications, IRQ acknowledgement
and reset. The [DMA tests](virtio-test.mjs) exercise scatter/gather I/O,
malformed descriptors, out-of-range sectors, index wrap, interrupt
suppression and frame delivery.

The [boot test](virtio-boot.mjs) formats a temporary 16 MiB ext4 disk.
Linux mounts it, writes and syncs a file, unmounts and powers off. A second
board reads the file using a disk reconstructed from the original image
and dirty ranges. Each boot checks the MAC, sends a broadcast ARP request
to Linux, verifies its Ethernet reply and checks both GIC interrupts.
This test runs offline. The SMP variant generates a temporary two-CPU DTB.
