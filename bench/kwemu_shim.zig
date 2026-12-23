// SPDX-License-Identifier: GPL-2.0-or-later
//! Benchmark entry points over kwemu's own test machine (src/a64/machine.zig),
//! built only under build/bench/. The guest sees one code window followed by
//! one data window at the same addresses as Blood's flat mapping.
const std = @import("std");
const mach = @import("a64/machine.zig");

const page = 4096;
var machine: mach.Machine = undefined;

/// Buffers for hosts that cannot pass their own memory (WebAssembly).
export fn kwb_alloc(len: usize) ?[*]u8 {
    const bytes = std.heap.page_allocator.alignedAlloc(u8, .fromByteUnits(16), len) catch return null;
    return bytes.ptr;
}

export fn kwb_setup(
    base: u64,
    code: [*]const u8,
    code_len: usize,
    data: [*]const u8,
    data_len: usize,
    frame: *const [110]u64,
) bool {
    // Physical memory: both windows plus room for page tables.
    machine = mach.Machine.initSize(std.heap.page_allocator, code_len + data_len + (1 << 20)) catch return false;
    const m = &machine;
    var off: usize = 0;
    while (off < code_len) : (off += page) {
        const pa = m.frame();
        @memcpy(m.bytes(pa), code[off..][0..page]);
        m.map(base + off, pa, 2 | 8); // R | X
    }
    const data_base = base + code_len;
    m.mapData(data_base, data_len / page);
    off = 0;
    while (off < data_len) : (off += page)
        @memcpy(m.at(data_base + off)[0..page], data[off..][0..page]);
    const r = &m.regs;
    @memcpy(&r.x, frame[0..31]);
    r.sp = frame[31];
    r.pc = frame[32];
    r.nzcv = @intCast(frame[33]);
    @memcpy(std.mem.asBytes(&r.v), std.mem.sliceAsBytes(frame[34..98]));
    r.fpcr = @intCast(frame[98]);
    r.fpsr = @intCast(frame[99]);
    r.tpidr_el0 = frame[100];
    m.cpu.icount = 0;
    return true;
}

/// Returns kwemu's event (0 = budget used up, 1 = SVC). `ref` selects the one-instruction
/// reference interpreter instead of the decoded-op tier.
export fn kwb_run(budget: u64, ref: bool) u32 {
    return if (ref) machine.runRef(budget) else machine.run(budget);
}

export fn kwb_finish(base: u64, code_len: usize, data: [*]u8, data_len: usize, frame: *[110]u64) void {
    const m = &machine;
    const r = &m.regs;
    @memcpy(frame[0..31], &r.x);
    frame[31] = r.sp;
    frame[32] = r.pc;
    frame[33] = r.nzcv;
    @memcpy(std.mem.sliceAsBytes(frame[34..98]), std.mem.asBytes(&r.v));
    frame[98] = r.fpcr;
    frame[99] = r.fpsr;
    frame[100] = r.tpidr_el0;
    frame[106] = m.cpu.icount;
    var off: usize = 0;
    while (off < data_len) : (off += page)
        @memcpy(data[off..][0..page], m.at(base + code_len + off)[0..page]);
}
