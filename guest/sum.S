// Freestanding A64. X0 points to X1 little-endian u32 values.
// X2 points to the u64 result. The host decides how to handle SVC.
.text
.global _start
_start:
    movz x3, #0
    cbz x1, .Ldone
.Lloop:
    ldr w4, [x0]
    add x3, x3, x4
    add x0, x0, #4
    subs x1, x1, #1
    b.ne .Lloop
.Ldone:
    str x3, [x2]
    svc #0
