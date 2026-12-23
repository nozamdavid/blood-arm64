// SPDX-License-Identifier: GPL-2.0-or-later
//! Independent, single-threaded kwemu reference. Each call resets the
//! architectural state, the reservation, instruction counter and memory.
const std = @import("std");
const decode = @import("a64/decode.zig");
const mach = @import("a64/machine.zig");
const core = @import("cpu/core.zig");

const base = 0x10000;
const page = 4096;
var machine: mach.Machine = undefined;

export fn oracle_init() bool {
    machine = mach.Machine.init(std.heap.page_allocator) catch return false;
    machine.code(base, &.{0});
    machine.mapData(base + page, 2);
    return true;
}

export fn oracle_close() void {
    machine.deinit();
}

export fn oracle_group(word: u32) [*:0]const u8 {
    return @tagName(decode.route(word));
}

export fn oracle_tick(f: *[110]u64, memory: *[3 * page]u8) u32 {
    const m = &machine;
    const r = &m.regs;
    const p = &m.cpu.priv;
    m.cpu.icount = 0;
    p.hart = .{};
    p.a64.isa = f[101];
    r.* = .{
        .sp = f[31],
        .pc = f[32],
        .nzcv = @intCast(f[33]),
        .fpcr = @intCast(f[98]),
        .fpsr = @intCast(f[99]),
        .tpidr_el0 = f[100],
    };
    @memcpy(&r.x, f[0..31]);
    @memcpy(std.mem.asBytes(&r.v), std.mem.sliceAsBytes(f[34..98]));
    for (0..3) |i| @memcpy(m.at(base + i * page), memory[i * page ..][0..page]);
    const event = m.runRef(1);
    for (0..3) |i| @memcpy(memory[i * page ..][0..page], m.at(base + i * page));
    @memcpy(f[0..31], &r.x);
    f[31] = r.sp;
    f[32] = r.pc;
    f[33] = r.nzcv;
    @memcpy(std.mem.sliceAsBytes(f[34..98]), std.mem.asBytes(&r.v));
    f[98] = r.fpcr;
    f[99] = r.fpsr;
    f[100] = r.tpidr_el0;
    if (p.hart.resv != core.no_resv) {
        f[102] = p.a64.excl_size;
        f[103] = p.hart.resv;
        f[104] = p.hart.resv_val;
        f[105] = p.a64.excl_val2;
    }
    return switch (event) {
        mach.EV_BUDGET => 0,
        mach.EV_ILLEGAL => 1,
        mach.EV_MISALIGNED => 3,
        mach.EV_FAULT => if (m.cpu.ev.addr >= base and m.cpu.ev.addr < base + 3 * page) 5 else 4,
        mach.EV_SYSCALL => 6,
        mach.EV_BREAKPOINT => 7,
        else => @panic("unexpected kwemu event"),
    };
}
