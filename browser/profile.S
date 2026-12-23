// Exercise the newer browser profile under the guest kernel. Exit 42 only
// after a tagged indirect branch, JSCVT, DotProd and a load-acquire succeed.
.text
.global _start
_start:
    // The test can deliberately request a Linux signal in a child process.
    ldr w4, [sp]
    cmp w4, #2
    b.eq illegal
    cmp w4, #3
    b.eq breakpoint
    adr x1, tagged
    orr x1, x1, #0x1000000000000000
    blr x1
    b fail
tagged:
    fmov d1, #2.5
    fjcvtzs w2, d1
    cmp w2, #2
    b.ne fail

    movi v0.4s, #0
    movi v1.16b, #5
    movi v2.16b, #2
    sdot v0.4s, v1.16b, v2.16b
    umov w3, v0.s[3]
    cmp w3, #40
    b.ne fail

    sub sp, sp, #16
    str w3, [sp]
    ldapr w0, [sp]
    add w0, w0, w2
    b exit
fail:
    mov w0, #1
exit:
    mov x8, #93
    svc #0
illegal:
    udf #0
breakpoint:
    brk #1
