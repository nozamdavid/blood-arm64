// The only CPU host capabilities are raw accesses to the kernel's linear RAM.
// All page walks, register access, instruction execution and events are in Blood.
export async function makeDispatch(bytes, ramBytes) {
  const module = await WebAssembly.compile(bytes);
  const imports = WebAssembly.Module.imports(module).map(i => i.module + "." + i.name).sort();
  if (imports.join() !== "env.ram_read32,env.ram_read8,env.ram_write32,env.ram_write8") {
    throw Error("Unexpected Blood host interface");
  }
  const access = await WebAssembly.compile(ramBytes);
  let blood, memory;
  const stats = { blood: 0, entries: 0, syscalls: 0, faults: 0, illegal: 0, breaks: 0, misaligned: 0, interrupts: 0, budgets: 0 };
  const names = ["budgets", "syscalls", "faults", "illegal", "breaks", "misaligned", "interrupts"];
  function dispatch(kernel, cpuPtr, regsPtr) {
    if (!blood) {
      memory = kernel.memory;
      const { exports: env } = new WebAssembly.Instance(access, { kernel: { memory } });
      blood = new WebAssembly.Instance(module, { env }).exports;
      blood.__wasm_call_ctors?.();
    }
    if (kernel.memory !== memory) throw Error("Kernel memory changed during execution");
    const ram = new DataView(memory.buffer);
    const cpu = Number(cpuPtr), regs = Number(regsPtr);
    if (ram.byteLength >= 2 ** 32 || cpu < 0 || cpu + 72 > ram.byteLength ||
        regs < 0 || regs + 800 > ram.byteLength) throw Error("Invalid CPU or task pointer");
    const start = ram.getBigUint64(cpu + 32, true);
    const left = ram.getBigUint64(cpu + 24, true);
    const event = blood.blood_run(cpu, regs, ram.byteLength);
    const retired = left - ram.getBigUint64(cpu + 24, true);
    if (!names[event] || event !== ram.getUint32(cpu + 40, true) ||
        retired < 0n || BigInt.asUintN(64, start + retired) !== ram.getBigUint64(cpu + 32, true)) {
      throw Error("Invalid Blood event or retirement count");
    }
    stats.entries++;
    stats.blood += Number(retired);
    stats[names[event]]++;
    return event;
  }
  return { dispatch, stats };
}
