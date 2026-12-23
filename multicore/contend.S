// A freestanding AArch64 Linux guest. Clone two tasks sharing one address
// space and pin one to each CPU. They update the same 64-bit counter using
// both LSE and load/store exclusive, then the parent checks the exact sum.
.text
.global _start
_start:
    mov x0, #0x111                 // CLONE_VM | SIGCHLD
    adr x1, child_stack_top
    mov x2, xzr
    mov x3, xzr
    mov x4, xzr
    mov x8, #220                   // clone
    svc #0
    cmp x0, #0
    b.lt fail
    mov x19, x0
    cset x20, eq                   // parent CPU 0, child CPU 1
    mov x3, #1
    lsl x3, x3, x20
    str x3, [sp, #-16]!
    mov x0, xzr
    mov x1, #8
    mov x2, sp
    mov x8, #122                   // sched_setaffinity
    svc #0
    cbnz x0, fail
    mov x0, sp
    mov x1, xzr
    mov x2, xzr
    mov x8, #168                   // getcpu
    svc #0
    cbnz x0, fail
    ldr w2, [sp]
    cmp w2, w20
    b.ne fail

    adr x2, shared
    mov x3, #1
    add x4, x2, #16
    ldaddal x3, x5, [x4]
1:  ldar x5, [x4]
    cmp x5, #2
    b.ne 1b

    mov x6, #5000
2:  ldaxr x7, [x2]
    add x7, x7, #1
    stlxr w8, x7, [x2]
    cbnz w8, 2b
    ldaddal x3, x5, [x2]
    subs x6, x6, #1
    b.ne 2b

    cbz x19, success
    mov x0, x19
    mov x1, sp
    mov x2, xzr
    mov x3, xzr
    mov x8, #260                   // wait4
    svc #0
    cmp x0, x19
    b.ne fail
    ldr w0, [sp]
    cbnz w0, fail
    adr x2, shared
    ldar x0, [x2]
    mov x1, #20000
    cmp x0, x1
    b.ne fail

    // A failed CAS must update its expected register and preserve RAM.
    mov x3, #999
    mov x4, #42
    casal x3, x4, [x2]
    cmp x3, x1
    b.ne fail
    ldr x5, [x2]
    cmp x5, x1
    b.ne fail
    casal x3, x4, [x2]
    ldr x5, [x2]
    cmp x5, #42
    b.ne fail

    // Exercise both halves of a 128-bit CASP and pair-exclusive.
    mov x6, #42
    mov x7, xzr
    mov x8, #67
    mov x9, #89
    caspal x6, x7, x8, x9, [x2]
3:  ldaxp x10, x11, [x2]
    cmp x10, x8
    b.ne fail
    cmp x11, x9
    b.ne fail
    stlxp w12, x11, x10, [x2]
    cbnz w12, 3b
    ldp x10, x11, [x2]
    cmp x10, x9
    b.ne fail
    cmp x11, x8
    b.ne fail
success:
    mov x0, #0
    b exit
fail:
    mov x0, #1
exit:
    mov x8, #93
    svc #0
.bss
.balign 64
shared:
    .skip 64
    .skip 8192
child_stack_top:
