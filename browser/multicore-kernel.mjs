// The pinned SMP build inlines kw_run inside Linux's user_mode_loop.
// Transform after applying the upstream patch, never ship the original bundle.
import b from "binaryen";
import assert from "node:assert/strict";
import { smpKernelFromBundle } from "./node_modules/unkernel/dist/_chunks/core.mjs";

export async function smpKernel(input) {
  const bytes = await smpKernelFromBundle(input);
  assert.ok(bytes);
  b.setDebugInfo(true);
  const m = b.readBinary(bytes);
  const fn = name => {
    const f = m.getFunction(name);
    assert.ok(f, name);
    return f;
  };
  const body = name => b.getFunctionInfo(fn(name)).body;
  const replace = (name, code) => b.Function.setBody(fn(name), code);
  const engine = /^\.L(?:a64|cpu|emu)\./;
  const names = Array.from({length: m.getNumFunctions()}, (_, i) =>
    b.getFunctionInfo(m.getFunctionByIndex(i)).name).filter(name => engine.test(name));
  assert.equal(names.length, 1279);

  // The Linux callers still set each CPU's IRQ word, physical bias and PGD.
  // Blood needs no private RAM here. All dispatch-local state is disposable
  // on a trap, a page table change or a return through kw[_secondary]_resume.
  replace("kw_cpu_init", m.memory.fill(m.i32.wrap(m.local.get(0, b.i64)),
    m.i32.const(0), m.i32.const(72)));
  for (const name of ["kw_host_reset", "kw_flush_tlb_range", "kw_flush_tlb_all"])
    replace(name, m.nop());
  replace("kw_abi_version", m.i32.const(7));
  replace("kw_set_isa", m.i64.const(0x3ffn));
  const pgd = b.Block.getChildAt(body("kw_set_pgd"), 0);
  assert.match(b.emitText(pgd), /i64.store .*offset=8[\s\S]*local.get \$0[\s\S]*local.get \$1/);
  replace("kw_set_pgd", pgd);

  const loopBody = (block, i) => b.getExpressionInfo(b.Block.getChildAt(block, i)).body;
  const user = body("user_mode_loop");
  const outer = loopBody(user, 13);
  const inner = loopBody(outer, 6);
  const run = b.Block.getChildren(inner);
  assert.equal(run.length, 15);
  assert.match(b.emitText(run[3]), /global.set \$kw_irq_flags/);
  assert.match(b.emitText(run[7]), /offset=24[\s\S]*local.get \$3/);
  assert.match(b.emitText(run[8]), /epochCatchUp/);
  assert.match(b.emitText(run[9]), /offset=256[\s\S]*local.get \$0/);
  assert.match(b.emitText(run[12]), /local.set \$67[\s\S]*local.get \$60/);
  assert.match(b.emitText(run[13]), /global.set \$kw_irq_flags/);
  // Keep the IRQ bracket, profiler and ptrace branches. The optimizer
  // duplicated the return code for the profiler ($60) and trap switch ($67).
  m.addFunctionImport("blood_dispatch", "unkernel", "blood_dispatch",
    b.createType([b.i64, b.i64]), b.i32);
  b.Block.setChildren(inner, [
    ...run.slice(0, 4),
    m.local.set(60, m.call("blood_dispatch", [m.local.get(3, b.i64), m.local.get(0, b.i64)], b.i32)),
    ...run.slice(12)
  ]);

  assert.equal(m.getNumElementSegments(), 1);
  const seg = b.getElementSegmentInfo(m.getElementSegmentByIndex(0));
  const split = seg.data.findIndex(name => engine.test(name));
  assert.equal(split, 8349);
  assert.equal(seg.data.length, split + 1027);
  assert.ok(seg.data.slice(split).every(name => engine.test(name)));
  m.removeElementSegment(seg.name);
  m.addActiveElementSegment(seg.table, seg.name, seg.data.slice(0, split), seg.offset);
  for (const name of names) m.removeFunction(name);
  for (const suffix of ["caps", "free", "compile"]) m.removeFunction("kw_host_jit_" + suffix + "|unkernel");
  assert.ok(m.validate(), "unresolved engine references");
  const output = Buffer.from(m.emitBinary());
  m.dispose();
  // Keep the feature banner accurate without relocating Linux strings.
  const banner = "kwemu: features %s (kwemu implements %#llx, enabled %#llx)";
  const offset = output.indexOf(banner);
  assert.ok(offset > 0 && offset === output.lastIndexOf(banner));
  output.write(banner.replaceAll("kwemu", "Blood"), offset);
  const compiled = new WebAssembly.Module(output);
  const imports = WebAssembly.Module.imports(compiled);
  assert.equal(imports.filter(i => i.name === "blood_dispatch").length, 1);
  assert.ok(!imports.some(i => i.name.startsWith("kw_host_jit")));
  const exported = WebAssembly.Module.exports(compiled).map(e => e.name);
  for (const entry of ["kw_resume", "kw_secondary_entry", "kw_secondary_resume"]) assert.ok(exported.includes(entry));
  assert.ok(!exported.some(name => /kw_(stock|run)/.test(name)));
  assert.equal(WebAssembly.Module.customSections(compiled, "unkernel.kernel.smp.kwpatch").length, 0);
  return output;
}
