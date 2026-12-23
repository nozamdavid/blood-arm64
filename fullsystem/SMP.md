# Two CPUs and board snapshots

The [Blood scheduler](smp.blood) runs two AArch64 processors on one host
thread. Linux boots CPU 0 in EL1h. Its PSCI CPU_ON call supplies the secondary
physical entry point and X0 context. CPU 1 starts with translation disabled,
DAIF masked and a distinct MPIDR. Linux schedules processes on both CPUs.

## Run it

From the repository root, complete the [board build](README.md#build-and-run)
and run

```sh
fullsystem/smp-build.sh
node fullsystem/smp-test.mjs
BOARD_DIR=build/smp python3 fullsystem/boot.py --cpus 2
```

[The build script](smp-build.sh) copies Linux and BusyBox from
`build/fullsystem/`, compiles the native and Wasm boards in `build/smp/`
and generates [a two-CPU DTB](smp-dtb.sh) with both timer PPI masks enabled.
Pass the two-CPU DTB when using `cpus: 2` in JavaScript. A single-CPU DTB
leaves the second CPU offline.

Inside the guest, try

```sh
cat /sys/devices/system/cpu/online
cat /proc/cpuinfo
/bin/busybox taskset 1 /bin/busybox echo cpu0-ok
/bin/busybox taskset 2 /bin/busybox echo cpu1-ok
cat /proc/interrupts
poweroff -f
```

[The integration test](smp-test.mjs) checks the secondary boot message,
`0-1` online, both pinned commands, timer interrupts and interprocessor
function calls on both CPUs, EL0 execution, system calls and poweroff.
It also takes a Wasm snapshot 13 iterations into a queued shell command.
After another 200,001 iterations, it checks that native replay, Wasm replay
and uninterrupted Wasm produce the same serial output and snapshot bytes,
including all RAM. It resumes the native result in Wasm and reads a file
created before the snapshot. These are execution tests on fixed workloads.

## Save and resume

The native host saves at piped EOF, Ctrl-], poweroff or the requested
`--steps` limit. A powered-off snapshot stays off. To save at a prompt
and resume in another process, run

```sh
export BOARD_DIR=build/smp
printf 'echo saved > /tmp/marker\n' | python3 fullsystem/boot.py --cpus 2 --save build/smp/shell.bin
printf 'cat /tmp/marker\npoweroff -f\n' | python3 fullsystem/boot.py --restore build/smp/shell.bin
unset BOARD_DIR
```

On restore, piped commands assume the shell is already waiting for input.
Use `--steps N` to advance a mid-boot snapshot without reading stdin.
The native serial host writes raw bytes, including any incomplete UTF-8
sequence restored from Wasm.

In JavaScript, supply the matching module and boot assets as byte arrays.

```js
import { createBoard } from "./host.mjs";

const board = await createBoard({wasm, image, dtb, initramfs, cpus: 2});
board.run(250000);
const snapshot = board.snapshot();
const resumed = await createBoard({wasm, restore: snapshot});
const {output, perCpu} = resumed.run(250000);
```

The snapshot is an independent Uint8Array. Version 1 stores the eight ASCII
bytes `BLDARM64`, then six little-endian u32 fields for version, slot count,
RAM size, queued input length, flags and partial UTF-8 length. Bit 0 marks
poweroff and bit 1 marks attached device backends. Little-endian u64 slots,
128 MiB of RAM, remaining input bytes and any incomplete output bytes follow.
The CPU count is inferred from the slot count.

Use trusted snapshots from the same board revision. They may contain guest
secrets. Format and size checks cannot authenticate the contents. External
storage, outstanding network traffic, timers in the host UI and JIT caches
are outside this format. A Wasm snapshot with [Virtio](virtio.md) requires
matching device backends and a separately saved copy of the disk at the
same instant. The native CLI rejects device-backed snapshots.

## Scheduling and state

- A round-robin quantum lasts at most 1,024 interpreter iterations. The
  remaining quantum survives serial output, device exits and host calls.
  Guest RAM, the distributor, serial port and 50 MHz counter are shared.
  General registers, vector registers, system registers, exclusive monitors,
  timer compares, GIC CPU interfaces and interrupt IDs 0–31 are private.
- A store conservatively invalidates the peer's exclusive reservation.
  Switching cores discards cached translations. Execution is serialized,
  with no weak-memory simulation or parallel host execution.
- WFI parks one CPU while the other can run. When all online CPUs sleep,
  time advances to the earliest timer deadline, capped at 10 ms. At the cap
  a spurious wake prevents a guest with disabled timers from stalling a
  host call. With cooperative idle enabled, status 8 yields the delay.
- Host-visible slots 0–767 always show CPU 0 and shared state. CPU 1's
  private fields use the same offsets plus 1,024. Slots 1,792–1,799 hold
  the CPU count, current CPU, secondary online flag, next CPU, two sleep
  flags, remaining quantum and last active CPU. Slots 1,800–1,807 contain
  two groups of four counters in cycles, EL0 cycles, IRQ and syscall order.
  Per-CPU counters sum to the aggregate counters. CPU hotplug is unsupported.
- Deterministic replay assumes identical initial bytes, host inputs, device
  events and call sequence. Fresh entropy, clock values, network events
  and different input schedules can change boot traces.

[The SGI model](smp_tests.blood) requires Blood verify to return Proved
with 385 states and 384 edges. It issues one software interrupt through the
production distributor with two enabled, initially idle CPU interfaces.
It exhausts 16 SGI IDs, two senders, three valid target filters and four
two-bit target masks. Each CPU's acknowledge value must identify the
expected source and interrupt or report spurious ID 1023. This finite
claim excludes multi-event interleavings, masking, priority changes,
scheduler liveness and Linux correctness.
