// SPDX-License-Identifier: GPL-2.0-or-later
//! Native, single-threaded adapter for unkernel's A64 reference dispatcher.
const std = @import("std");
const c = @import("common.zig");
const decode = @import("decode.zig");

extern fn arm64_step_full(frame: [*]u64, count: usize, word: u32) u32;
extern fn blood_last_trap_code() i32;

// Dispatch attempts, not retirements. A kwemu fault can retry the same word.
pub var accepted: u64 = 0;
pub var fallback: u64 = 0;

/// Copy explicitly. In kw_regs the word after NZCV is FPCR, which must survive.
pub fn tryStep(r: *c.Regs, word: u32, isa: u64) bool {
    // All guest memory traffic, exceptions, system state and cache operations
    // use kwemu, which owns the MMU, reservation, icount and invalidation.
    switch (decode.route(word)) {
        .ldst, .simd_ldst, .unallocated => return false,
        .branch => if (word >> 24 == 0xd4 or word >> 24 == 0xd5) return false,
        else => {},
    }
    var frame: [110]u64 = @splat(0);
    @memcpy(frame[0..31], &r.x);
    frame[31] = r.sp;
    frame[32] = r.pc;
    frame[33] = r.nzcv;
    @memcpy(std.mem.sliceAsBytes(frame[34..98]), std.mem.asBytes(&r.v));
    frame[98] = r.fpcr;
    frame[99] = r.fpsr;
    frame[100] = r.tpidr_el0;
    frame[101] = isa;
    const status = arm64_step_full(&frame, frame.len, word);
    // The FFI also returns zero on a trap. Never commit such a frame.
    if (blood_last_trap_code() != 0) @panic("Blood runtime trap");
    switch (status) {
        0 => {},
        1 => return false,
        else => @panic("invalid Blood register frame"),
    }
    @memcpy(&r.x, frame[0..31]);
    r.sp = frame[31];
    r.pc = frame[32];
    r.nzcv = @intCast(frame[33]);
    @memcpy(std.mem.asBytes(&r.v), std.mem.sliceAsBytes(frame[34..98]));
    r.fpcr = @intCast(frame[98]);
    r.fpsr = @intCast(frame[99]);
    return true;
}

pub fn step(s: c.St) c.Error!c.Exit {
    const word = try s.m.fetch(s.r.pc);
    if (!tryStep(s.r, word, s.m.priv.a64.isa)) {
        fallback += 1;
        return decode.exec(s, word);
    }
    accepted += 1;
    // Both paths have already advanced PC. Poll after branch-class words,
    // including taken branches to PC+4 and (conservatively) untaken ones.
    return if (decode.route(word) == .branch) .jump else .next;
}
