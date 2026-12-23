/* One read/execute image at a fixed address. Entry stubs come first. */
SECTIONS {
  . = 0x10000;
  .text : { KEEP(*(.text.start)) *(.text*) *(.rodata*) }
  /DISCARD/ : { *(.comment) *(.eh_frame) *(.note*) *(.llvm_addrsig) }
  .data : { *(.data*) *(.bss*) }
  ASSERT(SIZEOF(.data) == 0, "guests must not use writable globals")
  ASSERT(SIZEOF(.text) <= 0x10000, "guest image exceeds the code window")
}
