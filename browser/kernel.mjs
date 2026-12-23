// Adapt exactly the SHA-pinned, memory32, single-CPU kernel from build.mjs.
// The upstream release inlines CPU setup and specializes set_pgd for CPU 0.
import b from "binaryen";
import assert from "node:assert/strict";

const engine = /^\.L(?:a64|cpu|emu)\./;
function functions(mod) {
  return Array.from({ length: mod.getNumFunctions() }, (_, i) =>
    b.getFunctionInfo(mod.getFunctionByIndex(i)).name);
}

// The upstream SMP patch reconstructs a different kernel. Never ship it.
function singleCPU(bytes) {
  let pos = 8;
  function length() {
    let len = 0, shift = 0;
    for (; shift <= 28; shift += 7) {
      const n = bytes[pos++];
      len += (n & 127) * 2 ** shift;
      if (!(n & 128)) return len;
    }
    throw Error("Invalid Wasm length");
  }
  const chunks = [bytes.subarray(0, pos)];
  while (pos < bytes.length) {
    const start = pos, id = bytes[pos++];
    const len = length(), end = pos + len;
    assert.ok(end <= bytes.length);
    let name;
    if (id === 0) {
      const size = length();
      name = bytes.toString("utf8", pos, pos + size);
    }
    if (name !== "unkernel.kernel.smp.kwpatch") chunks.push(bytes.subarray(start, end));
    pos = end;
  }
  return Buffer.concat(chunks);
}

export function bloodKernel(input) {
  b.setDebugInfo(true);
  const mod = b.readBinary(singleCPU(input));
  const names = functions(mod).filter(name => engine.test(name));
  assert.equal(names.length, 1277);
  const fn = name => {
    const f = mod.getFunction(name);
    assert.ok(f, name);
    return f;
  };
  const block = name => b.getExpressionInfo(b.getFunctionInfo(fn(name)).body).children;
  const replace = (name, body) => b.Function.setBody(fn(name), body);

  // The Linux half computes AT_HWCAP and /proc/cpuinfo from the feature
  // table, installs phys_base and the IRQ pointer, then switches to init_mm.
  // Drop the inlined Zig initialization, cache reset and JIT capability probe.
  const setup = block("kw_cpu_setup");
  assert.equal(setup.length, 93);
  assert.match(b.emitText(setup[73]), /Cpu.resetCache/);
  assert.match(b.emitText(setup[80]), /scnprintf/);
  assert.match(b.emitText(setup[89]), /kw_set_pgd/);
  replace("kw_cpu_setup", mod.block(null, [
    mod.local.set(4, mod.i64.const(0x3ffn)),
    ...setup.slice(75, 82), ...setup.slice(87, 91), mod.i32.const(0)
  ], b.i32));
  // Blood discards all translations and exclusive state on every return.
  const pgd = block("kw_set_pgd")[0];
  assert.match(b.emitText(pgd), /1774984/); // &cpu0->pgd
  replace("kw_set_pgd", pgd);
  replace("kw_flush_tlb_range", mod.nop());
  replace("kw_flush_tlb_all", mod.nop());
  replace("kw_abi_version", mod.i32.const(7));
  mod.removeExport("kw_resume"); // snapshots contain old private CPU state
  mod.removeFunction("kw_resume");

  // Keep the Linux callers' symbol but make it a required import. There
  // is no original function body, secondary dispatch or fallback export.
  const { params, results } = b.getFunctionInfo(fn("kw_run"));
  assert.deepEqual(b.expandType(params), [b.i64, b.i64]);
  assert.equal(results, b.i32);
  mod.removeFunction("kw_run");
  mod.addFunctionImport("kw_run", "unkernel", "blood_dispatch", params, results);

  // All register helpers and 1024 JIT stubs occupy the table's suffix.
  assert.equal(mod.getNumElementSegments(), 1);
  const seg = b.getElementSegmentInfo(mod.getElementSegmentByIndex(0));
  const split = seg.data.findIndex(name => engine.test(name));
  assert.equal(split, 7801);
  assert.equal(seg.data.length, split + 1027);
  assert.ok(seg.data.slice(split).every(name => engine.test(name)));
  mod.removeElementSegment(seg.name);
  mod.addActiveElementSegment(seg.table, seg.name, seg.data.slice(0, split), seg.offset);
  for (const name of names) mod.removeFunction(name);
  for (const suffix of ["caps", "free", "compile"]) mod.removeFunction("kw_host_jit_" + suffix + "|unkernel");
  assert.ok(mod.validate(), "unresolved engine references");
  assert.ok(!functions(mod).some(name => engine.test(name)));
  const output = mod.emitBinary();
  mod.dispose();
  const compiled = new WebAssembly.Module(output);
  const imports = WebAssembly.Module.imports(compiled);
  assert.equal(imports.filter(i => i.name === "blood_dispatch").length, 1);
  assert.ok(!imports.some(i => i.name.startsWith("kw_host_jit")));
  assert.ok(!WebAssembly.Module.exports(compiled).some(i => /kw_(stock|run|resume)/.test(i.name)));
  assert.equal(WebAssembly.Module.customSections(compiled, "unkernel.kernel.smp.kwpatch").length, 0);
  console.log("Removed", names.length, "engine functions and", seg.data.length - split, "table entries.");
  return output;
}
