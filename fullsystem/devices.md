# Board devices

[The MMIO implementation](devices.blood) supplies the console and interrupt
controller described in [the device tree](board.dts). The console, interrupt
controller and timer state live in the board's slot array. [Virtio](virtio.md) adds optional host-backed
storage and Ethernet.

| Component | Physical address | Behavior |
| --- | --- | --- |
| GICv2 distributor | `0x08000000` | 64 IDs, two enable/pending/active banks, per-ID priorities, per-CPU targets and SGIs |
| GICv2 CPU interface | `0x08010000` | Enable, priority mask, highest pending ID, acknowledge, EOI and separate deactivation |
| PL011 | `0x09000000` | PrimeCell ID, control and baud registers, polled and interrupt-driven byte I/O, SPI 1 (ID 33) |

The [architectural timers](privilege.blood) drive virtual PPI 11 (ID 27)
and nonsecure physical PPI 14 (ID 30) through the level mask in slot 170.
The GIC delivers the lowest numerical priority below the CPU mask, then
the lowest interrupt ID on a tie. Acknowledge clears the software request
and marks the ID active. A level still asserted after deactivation can
interrupt again. No eligible source returns ID 1023.

The host feeds one received byte plus one into slot 171 only while empty.
Reading the data register consumes it. A store to the data register puts
the transmitted byte plus one into slot 172. The host drains and clears it
before resuming. Zero in either slot means empty, so NUL is representable.
The receive interrupt remains asserted until the guest reads the byte.
The transmitter is immediately ready again. Slots 180–235 hold device
register state and should initially be zero.

This is a functional subset for the Linux timer and console drivers.
[SMP](SMP.md) banks the CPU interface and IDs 0–31, routes SPIs by target
mask and reports the sending CPU for SGIs. The implementation omits
interrupt security grouping, a nested interrupt priority stack and edge
detection for external interrupts. The PL011 model omits serial timing,
flow control, DMA, error injection and FIFO thresholds.
The modem lines appear asserted. Unimplemented registers read as zero
and ignore writes.

Run [the device checks](devices_tests.blood) from the project root.

```sh
blood test fullsystem/devices_tests.blood
blood test --release fullsystem/devices_tests.blood
```

The tests cover AMBA identification, every input and output byte, timer
levels, masking, acknowledgement, EOI and split deactivation. A seeded
`verify.property` check samples 256 SGI pairs and priority settings.
These tests exercise specific transactions. They do not establish full
GIC or PL011 conformance.
