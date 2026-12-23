// SPDX-License-Identifier: GPL-2.0-or-later
const std = @import("std");
const blood = @import("a64/blood.zig");
const harness = @import("emu/harness_native.zig");

comptime {
    @import("a64/run.zig").exportAbi();
}

extern fn blood_thread_enter() i32;
extern fn blood_thread_leave() void;

pub fn main(init: std.process.Init) !u8 {
    if (blood_thread_enter() != 0) return error.BloodThread;
    defer blood_thread_leave();
    const args = try init.minimal.args.toSlice(init.arena.allocator());
    if (args.len == 1) {
        try @import("checks.zig").check();
        return 0;
    }
    const status = try harness.main(init);
    std.debug.print("[dispatch] Blood={d} kwemu={d}\n", .{ blood.accepted, blood.fallback });
    return status;
}
