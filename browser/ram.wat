;; The CPU's private stack and heap live in its own Wasm memory. These four
;; primitives access the Linux module's separate memory without a JS callback.
(module
 (import "kernel" "memory" (memory 1))
 (func (export "ram_read8") (param i32) (result i32) (i32.load8_u (local.get 0)))
 (func (export "ram_read32") (param i32) (result i32) (i32.load (local.get 0)))
 (func (export "ram_write8") (param i32 i32) (i32.store8 (local.get 0) (local.get 1)))
 (func (export "ram_write32") (param i32 i32) (i32.store (local.get 0) (local.get 1)))
)
