// Hand-written kernels with a fixed instruction mix.
// Entry: x0 = iterations, x1 = data (64 KiB source, then 64 KiB destination).
// The result is returned in x0.
.text

// Scalar sum of 16 Ki u32 words, one load, one add and a branch per element.
.global bench_sum
bench_sum:
    mov x9, #0
1:  mov x2, x1
    mov x3, #16384
2:  ldr w4, [x2], #4
    add x9, x9, w4, uxtw
    subs x3, x3, #1
    b.ne 2b
    subs x0, x0, #1
    b.ne 1b
    mov x0, x9
    ret

// 64 KiB copy with 64-bit register pairs, as in a general memcpy.
.global bench_copy
bench_copy:
    add x10, x1, #65536
1:  mov x2, x1
    mov x3, x10
    mov x4, #1024
2:  ldp x5, x6, [x2]
    ldp x7, x8, [x2, #16]
    ldp x11, x12, [x2, #32]
    ldp x13, x14, [x2, #48]
    add x2, x2, #64
    stp x5, x6, [x3]
    stp x7, x8, [x3, #16]
    stp x11, x12, [x3, #32]
    stp x13, x14, [x3, #48]
    add x3, x3, #64
    subs x4, x4, #1
    b.ne 2b
    subs x0, x0, #1
    b.ne 1b
    ldr x0, [x3, #-8]
    ret

// The same copy with Q register pairs, as in the AdvSIMD paths of libc.
.global bench_copy_q
bench_copy_q:
    add x10, x1, #65536
1:  mov x2, x1
    mov x3, x10
    mov x4, #1024
2:  ldp q0, q1, [x2]
    ldp q2, q3, [x2, #32]
    add x2, x2, #64
    stp q0, q1, [x3]
    stp q2, q3, [x3, #32]
    add x3, x3, #64
    subs x4, x4, #1
    b.ne 2b
    subs x0, x0, #1
    b.ne 1b
    ldr x0, [x3, #-8]
    ret

// Byte loop: copy and count zero bytes, as in naive string code.
.global bench_bytes
bench_bytes:
    mov x9, #0
    add x10, x1, #65536
1:  mov x2, x1
    mov x3, x10
    mov x4, #65536
2:  ldrb w5, [x2], #1
    strb w5, [x3], #1
    cmp w5, #0
    cinc x9, x9, eq
    subs x4, x4, #1
    b.ne 2b
    subs x0, x0, #1
    b.ne 1b
    mov x0, x9
    ret

// Register-only mixing: shifts, logic, multiply, rotate and select.
.global bench_alu
bench_alu:
    ldr x2, =0x9e3779b97f4a7c15
    ldr x3, =0x2545f4914f6cdd1d
    mov x4, #0
    mov x5, #1
    lsl x0, x0, #10
1:  eor x2, x2, x2, lsl #13
    eor x2, x2, x2, lsr #7
    eor x2, x2, x2, lsl #17
    madd x4, x2, x3, x4
    add w5, w5, w4, lsr #3
    ror x6, x4, #29
    cmp x6, x2
    csel x4, x4, x6, lo
    and x7, x2, #0xff00ff00ff00ff
    orr x5, x5, x7
    ubfx x8, x4, #11, #23
    sub x5, x5, x8
    subs x0, x0, #1
    b.ne 1b
    eor x0, x4, x5
    ret
