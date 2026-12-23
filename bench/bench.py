#!/usr/bin/env python3
"""Run the same AArch64 kernels on kwemu and on Blood, check state, report MIPS.

Each sample is a fresh process. Native samples are pinned to one quiet CPU and
timed in thread CPU time. WebAssembly samples are unpinned and timed in wall
time. Only the run calls are timed. Engines are interleaved, order rotating.
"""

import argparse
import ctypes as c
import hashlib
import json
import os
from pathlib import Path
import platform
import random
import statistics
import struct
import subprocess
import sys
import time

BASE = 0x10000
CODE = 0x10000
DATA = 0x100000
U64 = (1 << 64) - 1
Frame = c.c_uint64 * 110

# Outer iteration counts give roughly 20-60 million retired instructions.
WORKLOADS = {
    "sum": ("asm", 400),
    "copy": ("asm", 2000),
    "copy_q": ("asm", 2500),
    "bytes": ("asm", 60),
    "alu": ("asm", 2500),
    "sieve": ("c", 40),
    "sort": ("c", 100),
    "calls": ("c", 200),
    "sha": ("c", 120),
    "fp": ("c", 100),
}


def build_guests(src, out, clang, lld, objcopy):
    """One flat image per workload: entry stub, then the kernel."""
    flags = [clang, "--target=aarch64-none-elf", "-O2", "-ffreestanding", "-fno-builtin",
             "-fno-pic", "-fno-vectorize", "-fno-slp-vectorize", "-mcpu=generic", "-c"]
    for name in ("asm.S", "c.c"):
        subprocess.run(flags + [str(src / name), "-o", str(out / (name.split(".")[0] + ".o"))], check=True)
    for name, (unit, _) in WORKLOADS.items():
        stub = out / f"start-{name}.S"
        stub.write_text('.section .text.start,"ax"\n.global _start\n_start:\n'
                        f"    bl bench_{name}\n    svc #0\n")
        subprocess.run(flags + [str(stub), "-o", str(out / f"start-{name}.o")], check=True)
        elf = out / f"{name}.elf"
        subprocess.run([lld, "-T", str(src / "link.ld"), "-e", "_start", "--gc-sections",
                        str(out / f"start-{name}.o"), str(out / f"{unit}.o"), "-o", str(elf)], check=True)
        subprocess.run([objcopy, "-O", "binary", str(elf), str(out / f"{name}.bin")], check=True)


def guest_data():
    """128 KiB of deterministic input followed by zeroed heap and stack."""
    return bytearray(random.Random(1).randbytes(128 * 1024)) + bytearray(DATA - 128 * 1024)


def initial(path, iterations):
    code = bytearray(Path(path).read_bytes())
    code += bytes(CODE - len(code))
    data = guest_data()
    frame = Frame()
    frame[0] = iterations
    frame[1] = BASE + CODE
    frame[31] = BASE + CODE + DATA - 64
    frame[32] = BASE
    frame[101] = 0xFF
    return code, data, frame


def child(kind, lib_path, image, iterations):
    """One sample. Prints JSON with time, retired count and a state digest."""
    code, data, frame = initial(image, iterations)
    lib = c.CDLL(lib_path)
    budget = 2**32 - 1
    if kind == "blood":
        flat = code + data
        mem = (c.c_uint8 * len(flat)).from_buffer(flat)
        perms = (c.c_uint8 * len(flat)).from_buffer(bytearray(b"\x05" * CODE + b"\x03" * DATA))
        run = lib.arm64_run_full
        run.restype = c.c_uint64
        run.argtypes = [c.c_void_p, c.c_size_t, c.c_void_p, c.c_size_t,
                        c.c_void_p, c.c_size_t, c.c_uint64, c.c_uint32]
        if lib.blood_thread_enter():
            raise RuntimeError("cannot register thread")
        start = time.thread_time_ns()
        out = run(frame, len(frame), mem, len(flat), perms, len(flat), BASE, budget)
        elapsed = time.thread_time_ns() - start
        if lib.blood_last_trap_code():
            raise RuntimeError("Blood runtime trap")
        status, retired = out >> 32, out & 0xFFFFFFFF
        if status != 6:
            raise RuntimeError(f"Blood stopped with status {status} at {frame[32]:#x}")
        memory = flat[CODE:]
    else:
        lib.kwb_setup.argtypes = [c.c_uint64, c.c_void_p, c.c_size_t, c.c_void_p, c.c_size_t, c.c_void_p]
        lib.kwb_setup.restype = c.c_bool
        lib.kwb_run.argtypes = [c.c_uint64, c.c_bool]
        lib.kwb_finish.argtypes = [c.c_uint64, c.c_size_t, c.c_void_p, c.c_size_t, c.c_void_p]
        code_view = (c.c_uint8 * CODE).from_buffer(code)
        data_view = (c.c_uint8 * DATA).from_buffer(data)
        if not lib.kwb_setup(BASE, code_view, CODE, data_view, DATA, frame):
            raise RuntimeError("kwemu setup failed")
        start = time.thread_time_ns()
        event = lib.kwb_run(budget, kind == "kwemu-ref")
        elapsed = time.thread_time_ns() - start
        if event != 1:
            raise RuntimeError(f"kwemu stopped with event {event}")
        lib.kwb_finish(BASE, CODE, data_view, DATA, frame)
        retired = frame[106]
        memory = data
    state = struct.pack("<101Q", *frame[:101])
    print(json.dumps({
        "ns": elapsed,
        "retired": retired,
        "x0": frame[0],
        "state": hashlib.sha256(state + bytes(memory)).hexdigest(),
    }))


def busy_ticks():
    ticks = {}
    for line in Path("/proc/stat").read_text().splitlines():
        name, *values = line.split()
        if name.startswith("cpu") and name != "cpu":
            values = list(map(int, values[:8]))
            ticks[int(name[3:])] = sum(values) - values[3] - values[4]
    return ticks


def quietest_cpu():
    """The CPU whose whole physical core was least busy over two seconds."""
    before = busy_ticks()
    time.sleep(2)
    after = busy_ticks()

    def load(cpu):
        path = Path(f"/sys/devices/system/cpu/cpu{cpu}/topology/thread_siblings_list")
        siblings = [cpu]
        if path.exists():
            siblings = []
            for part in path.read_text().strip().split(","):
                lo, _, hi = part.partition("-")
                siblings += range(int(lo), int(hi or lo) + 1)
        return sum(after[s] - before[s] for s in siblings), -cpu

    return min(os.sched_getaffinity(0), key=load)


def cpu_name():
    try:
        for line in Path("/proc/cpuinfo").read_text().splitlines():
            if line.startswith("model name"):
                return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor()


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", type=Path, required=True, help="directory for guest images and results")
    ap.add_argument("--blood", action="append", default=[], metavar="NAME=LIB")
    ap.add_argument("--kwemu", help="kwemu benchmark shim (shared library)")
    ap.add_argument("--blood-wasm", action="append", default=[], metavar="NAME=MODULE")
    ap.add_argument("--linux-wasm", action="append", default=[], metavar="NAME=MODULE",
                    help="linuxcpu.wasm: Blood behind its software page walker")
    ap.add_argument("--kwemu-wasm", help="kwemu shim built for wasm64 (decoded tier and reference)")
    ap.add_argument("--kwemu-wasm-jit", help="kwemu shim built for wasm64 with its JIT")
    ap.add_argument("--jit-host", help="unkernel's test/kwemu-jit-host.mjs")
    ap.add_argument("--node", default="node")
    ap.add_argument("--runs", type=int, default=9)
    ap.add_argument("--cpu", type=int, default=None, help="CPU to pin samples to")
    ap.add_argument("--only", help="comma-separated workload names")
    ap.add_argument("--scale", type=float, default=1.0, help="multiply iteration counts")
    ap.add_argument("--clang", default="clang")
    ap.add_argument("--lld", default="ld.lld")
    ap.add_argument("--objcopy", default="llvm-objcopy")
    args = ap.parse_args()

    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    build_guests(Path(__file__).resolve().parent / "guests", out, args.clang, args.lld, args.objcopy)

    engines = {}
    if args.kwemu:
        lib = str(Path(args.kwemu).resolve())
        engines["kwemu-tier"] = ("kwemu-tier", lib)
        engines["kwemu-ref"] = ("kwemu-ref", lib)
    for spec in args.blood:
        name, _, lib = spec.partition("=")
        engines[name] = ("blood", str(Path(lib).resolve()))
    if args.kwemu_wasm_jit:
        engines["kwemu-jit"] = ("wasm:kwemu-jit", str(Path(args.kwemu_wasm_jit).resolve()))
    if args.kwemu_wasm:
        lib = str(Path(args.kwemu_wasm).resolve())
        engines["kwemu-tier"] = ("wasm:kwemu-tier", lib)
        engines["kwemu-ref"] = ("wasm:kwemu-ref", lib)
    for spec in args.blood_wasm:
        name, _, lib = spec.partition("=")
        engines[name] = ("wasm:blood", str(Path(lib).resolve()))
    for spec in args.linux_wasm:
        name, _, lib = spec.partition("=")
        engines[name] = ("wasm:linuxcpu", str(Path(lib).resolve()))
    if not engines:
        ap.error("no engines")
    (out / "data.bin").write_bytes(guest_data())
    everywhere = os.sched_getaffinity(0)

    cpu = args.cpu if args.cpu is not None else quietest_cpu()
    os.sched_setaffinity(0, {cpu})
    names = args.only.split(",") if args.only else list(WORKLOADS)
    order = list(engines)
    results = {}
    for workload in names:
        iterations = max(1, int(WORKLOADS[workload][1] * args.scale))
        samples = {name: [] for name in engines}
        reference = None
        for rep in range(args.runs):
            shift = rep % len(order)
            for name in order[shift:] + order[:shift]:
                kind, lib = engines[name]
                image = str(out / f"{workload}.bin")
                if kind.startswith("wasm:"):
                    command = [args.node, str(Path(__file__).resolve().with_name("wasm.mjs")), kind[5:], lib,
                               image, str(out / "data.bin"), str(iterations)]
                    if args.jit_host:
                        command.append(str(Path(args.jit_host).resolve()))
                    # V8 and kwemu's JIT compile on other threads: do not pin.
                    pin = everywhere
                else:
                    command = [sys.executable, str(Path(__file__).resolve()), "--child", kind, lib,
                               image, str(iterations)]
                    pin = {cpu}
                proc = subprocess.run(command, capture_output=True, text=True,
                                      preexec_fn=lambda: os.sched_setaffinity(0, pin))
                if proc.returncode:
                    raise SystemExit(f"{workload}/{name} failed:\n{proc.stderr}")
                sample = json.loads(proc.stdout)
                check = (sample["retired"], sample["x0"], sample["state"])
                if reference is None:
                    reference = (name, check)
                elif check != reference[1]:
                    raise SystemExit(f"{workload}: {name} disagrees with {reference[0]}: "
                                     f"{check} != {reference[1]}")
                samples[name].append(sample["ns"])
        retired = reference[1][0]
        results[workload] = {
            "iterations": iterations,
            "retired": retired,
            "x0": reference[1][1],
            "state": reference[1][2],
            "ns": samples,
        }
        row = "  ".join(f"{n} {retired * 1e3 / statistics.median(v):8.1f}" for n, v in samples.items())
        print(f"{workload:7} {retired / 1e6:6.1f}M  {row}  MIPS", flush=True)

    report = {
        "host": {"cpu": cpu_name(), "pinned": cpu, "kernel": platform.release(),
                 "load": os.getloadavg()},
        "runs": args.runs,
        "engines": {n: {"kind": k, "sha256": hashlib.sha256(Path(p).read_bytes()).hexdigest()}
                    for n, (k, p) in engines.items()},
        "workloads": results,
    }
    (out / "results.json").write_text(json.dumps(report, indent=1))
    table = summarize(report)
    (out / "results.md").write_text(table)
    print("\n" + table)


def summarize(report):
    wasm = any(e["kind"].startswith("wasm:") for e in report["engines"].values())
    clock = "wall time" if wasm else "thread CPU time"
    names = list(report["engines"])
    speed = {w: {n: r["retired"] * 1e3 / statistics.median(r["ns"][n]) for n in names}
             for w, r in report["workloads"].items()}
    lines = [f"Median MIPS (million guest instructions per second of {clock}).", "",
             "| Workload | Retired | " + " | ".join(names) + " |",
             "| --- | ---: |" + " ---: |" * len(names)]
    for w, row in speed.items():
        retired = report["workloads"][w]["retired"]
        lines.append(f"| {w} | {retired:,} | " + " | ".join(f"{row[n]:.1f}" for n in names) + " |")
    geo = {n: statistics.geometric_mean(row[n] for row in speed.values()) for n in names}
    lines.append("| **geometric mean** | | " + " | ".join(f"{geo[n]:.1f}" for n in names) + " |")
    spread = max((max(v) - min(v)) / statistics.median(v)
                 for r in report["workloads"].values() for v in r["ns"].values())
    lines += ["", f"Runs per cell: {report['runs']}. Worst (max-min)/median over all cells: {spread:.1%}."]
    return "\n".join(lines) + "\n"


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--child":
        kind, lib, image, iterations = sys.argv[2:]
        child(kind, lib, image, int(iterations))
    else:
        main()
