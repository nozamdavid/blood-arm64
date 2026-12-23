// SPDX-License-Identifier: GPL-2.0-or-later
const std = @import("std");
const blood = @import("a64/blood.zig");
const mach = @import("a64/machine.zig");
const Cpu = @import("emu/kwemu.zig").Cpu;

extern fn kw_run(cpu: *Cpu, regs: *mach.Regs) u32;

const pc = 0x10000;
const data = 0x20000;

pub fn check() !void {
    var oracle = try mach.Machine.init(std.heap.page_allocator);
    defer oracle.deinit();
    try compareWords(&oracle);
    var hybrid = try mach.Machine.init(std.heap.page_allocator);
    defer hybrid.deinit();
    try sum(&oracle, &hybrid);
}

// Every word must be accepted by Blood without fallback. Compare to kwemu's
// original decoder via the real page tables and a budget of one instruction.
fn compareWords(m: *mach.Machine) !void {
    const words = [_]u32{
        0x91000401, 0x117fffff, 0xd10043ff, 0xf100041f, // immediate, SP and CMP
        0x8b010002, 0xab01fc02, 0x6b417c1f, 0xeb817c02, // shifted ADD/SUB
        0x8ac10402, 0xaa210002, 0xca010002, 0xea810002, // logical
        0xd2800542, 0xf2e24682, 0x12800002, // move wide
        0x17ffffff, 0x94000004, 0x54ffffe1, 0x5400004d, // B, BL, B.ne, B.le
        0xb4000040, 0x35000040, 0xb6f80040, 0x37000040, // CBZ, CBNZ, TBZ, TBNZ
        0xd63f03c0, 0xd65f03c0, // BLR X30, RET
        0x4e010c02, 0x4e218402, 0x6e201c22, // DUP, ADD and EOR vectors
        0x1e212802, 0x1e260022, 0x1e202028, // FADD, FMOV, FCMP
        0x4e284822, 0x9ac14c02, // AESE and CRC32X
    };
    m.code(pc, &words);
    for (words, 0..) |word, i| {
        for (0..16) |flags| {
            const values = [_]u64{ 0, 1, 0xffff_ffff, 0x8000_0000, 0x7fff_ffff_ffff_ffff, 0x8000_0000_0000_0000, 0xffff_ffff_ffff_ffff, 0x1357_9bdf_8642_ace0 };
            m.regs = .{ .pc = pc + i * 4, .sp = 0x1234_5678_ffff_fff0, .nzcv = @intCast(flags << 28), .fpcr = 0x0040_0000, .tpidr_el0 = 0x6789 };
            for (&m.regs.x, 0..) |*x, n| x.* = n * 31 + 1;
            m.regs.x[0] = values[flags % values.len];
            m.regs.x[1] = values[(flags + 3) % values.len];
            m.regs.x[30] = 0x1234;
            m.regs.v[1] = 0xdead_beef;
            var actual = m.regs;
            if (!blood.tryStep(&actual, word, m.cpu.priv.a64.isa) or m.runRef(1) != mach.EV_BUDGET or !std.meta.eql(actual, m.regs)) {
                std.debug.print("word=0x{x} initial NZCV={x}\n", .{ word, flags });
                return error.DifferentStep;
            }
        }
    }
    std.debug.print("[kwemu] {d} direct Blood steps matched runRef, no fallback\n", .{words.len * 16});
}

fn sum(oracle: *mach.Machine, hybrid: *mach.Machine) !void {
    const code align(4) = @embedFile("sum.bin").*;
    const words = std.mem.bytesAsSlice(u32, code[0..code.len]);
    for ([_]*mach.Machine{ oracle, hybrid }) |m| {
        m.code(pc, words);
        m.regs = .{ .pc = pc };
        m.regs.x[0] = data;
        m.regs.x[1] = 5;
        m.regs.x[2] = data + 256;
        m.cpu.icount = 0;
    }
    // Leave the input page unmapped to force a fault at the first LDR.
    hybrid.cpu.budget = 100;
    if (kw_run(hybrid.cpu, &hybrid.regs) != mach.EV_FAULT or oracle.run(100) != mach.EV_FAULT or
        !std.meta.eql(hybrid.cpu.ev, oracle.cpu.ev) or !std.meta.eql(hybrid.regs, oracle.regs) or
        hybrid.regs.pc != pc + 8 or hybrid.cpu.icount != 2 or hybrid.cpu.budget != 98)
        return error.DifferentFault;

    const input = [_]u32{ 3, 5, 7, 11, 13 };
    for ([_]*mach.Machine{ oracle, hybrid }) |m| {
        m.mapData(data, 1);
        @memcpy(m.at(data)[0..@sizeOf(@TypeOf(input))], std.mem.sliceAsBytes(&input));
    }
    // Resume at the faulting word. The unmodified tier and hybrid must
    // agree at every exit, including SVC retirement by kwemu.
    while (true) {
        hybrid.cpu.budget = 1;
        const event = kw_run(hybrid.cpu, &hybrid.regs);
        if (event != oracle.run(1) or !std.meta.eql(oracle.regs, hybrid.regs) or
            oracle.cpu.icount != hybrid.cpu.icount or oracle.cpu.budget != hybrid.cpu.budget or
            !std.mem.eql(u8, oracle.at(data), hybrid.at(data))) return error.DifferentSum;
        if (event == mach.EV_SYSCALL) break;
        if (event != mach.EV_BUDGET or hybrid.cpu.icount >= 29) return error.UnexpectedStop;
    }
    const result = std.mem.readInt(u64, hybrid.at(data + 256)[0..8], .little);
    if (result != 39 or hybrid.regs.pc != pc + 36 or hybrid.cpu.icount != 29 or
        blood.accepted != 22 or blood.fallback != 8) return error.WrongSum;
    std.debug.print("[kwemu] sum={d} retired={d} Blood={d} kwemu attempts={d} (includes fault and retry)\n", .{
        result, hybrid.cpu.icount, blood.accepted, blood.fallback,
    });
}
