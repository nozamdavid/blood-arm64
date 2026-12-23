#!/usr/bin/env python3
"""Check production span and page arithmetic against widened specifications."""

import re
from pathlib import Path

import z3


ROOT = Path(__file__).resolve().parents[1]
MAX64 = (1 << 64) - 1
PAGE = 4096
VA_LIMIT = 1 << 48


def function_source(path, function):
    source = (ROOT / path).read_text(encoding="utf-8")
    match = re.search(rf"^(?:priv|pub) fn {function}\(.*?^\}}", source, re.M | re.S)
    if match is None:
        raise SystemExit(f"Source contract missing function {path}:{function}")
    return match[0]


def match_source(path, function, fragments):
    # Each fragment must occur exactly as written, in order, within the function.
    body = function_source(path, function)
    for fragment in fragments:
        start = body.find(fragment)
        if start < 0:
            raise SystemExit(f"Source contract drift in {path}:{function}\n{fragment}")
        body = body[start + len(fragment):]


def check_source_contracts():
    for function in ("tick", "execute_word"):
        match_source("arm64/memory.blood", function, ["""    if data.len() != perms.len() || (data.len() > 0 && data.len() - 1 > std.u64.MAX - base) {
        return .InvalidMap
    }"""])
    match_source("arm64/memory.blood", "validate_span", ["""    let fault = Fault { kind: .Alignment, access, address, width }
    if aligned && address % width != 0 { return .Some(fault) }
    fault.kind = .Bounds
    if address < base || width > perms.len() { return .Some(fault) }
    let offset = address - base
    if offset > perms.len() - width { return .Some(fault) }
    let required = match access {
        .Fetch => EXECUTE,
        .Load => READ,
        .Store => WRITE,
    }
    fault.kind = .Permission
    for i in 0..width {
        if (perms[offset + i] & required) == 0 { return .Some(fault) }
    }
    .None
}"""])
    memory = (ROOT / "arm64/memory.blood").read_text(encoding="utf-8")
    if "\npub const READ: u8 = 1\npub const WRITE: u8 = 2\npub const EXECUTE: u8 = 4\n" not in memory:
        raise SystemExit("Source contract drift in arm64/memory.blood permission masks")
    route = "let p = if i < split { first + i.to_u32() } else { second + (i - split).to_u32() }"
    preflight = [
        "let .Some(first) = translate(mut mmu, va, access) else { return .Some(fault(va, access)) }",
        """    let split = 4096 - (va & 4095)
    let second: u32 = 0
    if n > split {
        let .Some(next) = translate(mut mmu, va + split, access) else {
            return .Some(fault(va + split, access))
        }
        second = next
    }""",
    ]
    byte_loops = [
        "for i in 0..n {\n        " + route + "\n        bytes[i] = Ram.read8(p).to_u8()",
        "for i in 0..n {\n            if bytes[i] != original[i] {\n                " + route,
        "Ram.write8(p, bytes[i].to_u32())",
    ]
    run_path = "linuxcpu/run.blood"
    access_call = "access_ram(mut c, word, va, access, n, first, split, second)"
    if access_call in function_source(run_path, "memory"):
        match_source(run_path, "memory", preflight + [access_call])
        match_source("linuxcpu/access.blood", "access_ram", byte_loops)
    else:
        match_source(run_path, "memory", preflight + byte_loops)
    match_source("linuxcpu/mmu.blood", "translate", [
        "if va >> 48 != 0 { return .None }",
        "let offset = va.to_u32() & 4095",
        "if mmu.vpn[slot] == vpn { return .Some(mmu.page[slot] + offset) }",
        "if page > mmu.size - 4096 { return .None }",
        "mmu.page[slot] = page.to_u32()",
        ".Some(page.to_u32() + offset)",
    ])
    match_source("linuxcpu/run.blood", "blood_run", [
        "if size < 4096 || cpu > size - 72 || regs > size - 800 { return ILLEGAL }",
        "size: size.to_u64()",
    ])


def widesum(left, right):
    """Widen u64s to 65 bits for adding two u64 operands without wrap."""
    return z3.ZeroExt(1, left) + z3.ZeroExt(1, right)


def u32(value):
    return z3.Extract(31, 0, value)


def check(name, assumptions, claim, expected=z3.unsat):
    solver = z3.SolverFor("QF_BV")
    solver.set(timeout=180_000)
    solver.add(*assumptions, z3.Not(claim))
    result = solver.check()
    if result != expected:
        detail = solver.reason_unknown() if result == z3.unknown else ""
        if result == z3.sat:
            detail = str(solver.model())
        raise SystemExit(f"{name}: expected {expected}, got {result}\n{detail}")
    if result == z3.sat:
        model = solver.model()
        witness = ", ".join(f"{d.name()}={model[d].as_long():#x}" for d in sorted(model, key=str))
        print(f"SAT   {name} ({witness})", flush=True)
    else:
        print(f"UNSAT {name}", flush=True)


def prove_spans():
    base, length, perms_len, address, width, i, j = z3.BitVecs(
        "base length perms_len address width i j", 64
    )
    # Blood's checked operations are defined on their short-circuit paths:
    # length - 1 only when nonempty, address - base and length - width only
    # after their respective unsigned ordering checks.
    accepts_map = z3.And(length == perms_len, z3.Or(length == 0, z3.ULE(length - 1, MAX64 - base)))
    map_end = widesum(base, length)
    map_spec = z3.And(length == perms_len, z3.ULE(map_end, 1 << 64))
    check("mapping guard equals the widened half-open interval", [], accepts_map == map_spec)
    wrapped_map = z3.And(length == perms_len, z3.UGE(base + length, base))
    check("control: requiring the exclusive endpoint to fit u64", [length != 0],
          wrapped_map == map_spec, z3.sat)

    offset = address - base
    accepts_span = z3.And(z3.UGE(address, base), z3.ULE(width, length), z3.ULE(offset, length - width))
    span_end = widesum(address, width)
    span_spec = z3.And(z3.UGE(address, base), z3.ULE(span_end, map_end))
    check("span guard equals containment of the widened interval", [accepts_map, width != 0],
          accepts_span == span_spec)
    wrapped_span = z3.And(z3.UGE(address, base), z3.ULE(width, length), z3.ULE(offset + width, length))
    check("control: adding width before the bounds check", [accepts_map, width != 0],
          wrapped_span == span_spec, z3.sat)

    byte = offset + i
    byte_address = widesum(address, i)
    check("every permission index is in bounds and names the requested byte",
          [accepts_map, accepts_span, z3.ULT(i, width)],
          z3.And(z3.ULT(byte, length), z3.ULE(byte_address, MAX64),
                 widesum(base, byte) == byte_address))

    # Every mapped byte in the requested interval is checked. Subtracting the
    # start offset gives the corresponding loop index, inversely to offset+i.
    mapped_address = widesum(base, j)
    check("every requested mapped byte has a corresponding permission check",
          [accepts_map, accepts_span, z3.ULT(j, length),
           z3.ULE(z3.ZeroExt(1, address), mapped_address), z3.ULT(mapped_address, span_end)],
          z3.And(z3.UGE(j, offset), z3.ULT(j - offset, width), offset + (j - offset) == j))

    perms = z3.BitVec("perms", 8)
    access = z3.BitVec("access", 2)
    execute, read, write = (z3.BitVecVal(mask, 8) for mask in (4, 1, 2))
    required = z3.If(access == 0, execute, z3.If(access == 1, read, write))
    selected_bit = z3.Or(z3.And(access == 0, z3.Extract(2, 2, perms) == 1),
                        z3.And(access == 1, z3.Extract(0, 0, perms) == 1),
                        z3.And(access == 2, z3.Extract(1, 1, perms) == 1))
    check("the required permission is precisely the Fetch, Load or Store bit", [z3.ULE(access, 2)],
          ((perms & required) != 0) == selected_bit)


def prove_page_routing():
    va, n, i, first_page, second_page = z3.BitVecs("va n i first_page second_page", 64)
    size = z3.BitVec("size", 32)
    va_offset = va & (PAGE - 1)
    split = PAGE - va_offset
    page_number = z3.LShR(z3.ZeroExt(1, va), 12)
    last_page = z3.LShR(widesum(va, n) - 1, 12)
    crosses = z3.UGT(n, split)
    span = [z3.ULT(va, VA_LIMIT), n != 0, z3.ULE(n, 64)]
    check("the router requests exactly the pages in the transfer", span,
          z3.And(last_page == z3.If(crosses, page_number + 1, page_number),
                 z3.ULE(n, PAGE + split)))
    check("control: translating a second page when the transfer ends on the boundary", span,
          z3.UGE(n, split) == (last_page != page_number), z3.sat)

    next_va = va + split
    check("next translation is the page start and respects the low-48-bit ceiling", span + [crosses],
          z3.And(z3.ZeroExt(1, next_va) == (page_number + 1) << 12,
                 (z3.LShR(next_va, 48) != 0) == z3.UGE(widesum(va, n) - 1, VA_LIMIT)))

    ram_size = z3.ZeroExt(32, size)
    frame_limit = ram_size - PAGE
    translated = span + [
        z3.UGE(size, PAGE), z3.ULE(first_page, frame_limit),
        z3.Implies(crosses, z3.And(z3.ULT(next_va, VA_LIMIT), z3.ULE(second_page, frame_limit))),
        z3.ULT(i, n),
    ]
    # Model the u32 returned by translate, then the u32 address used in each
    # RAM loop. Keep frames independent to cover noncontiguous and aliased pages.
    first = u32(first_page) + u32(va_offset)
    second = z3.If(crosses, u32(second_page), 0)
    routed = z3.If(z3.ULT(i, split), first + u32(i), second + u32(i - split))
    virtual_byte = widesum(va, i)
    frame = z3.If(z3.LShR(virtual_byte, 12) == page_number, first_page, second_page)
    physical_byte = z3.ZeroExt(1, frame) + (virtual_byte & (PAGE - 1))
    check("each routed byte equals its translated physical address and fits RAM", translated,
          z3.And(z3.ZeroExt(33, routed) == physical_byte,
                 z3.ULT(physical_byte, z3.ZeroExt(33, size))))
    mutated_route = z3.If(z3.ULT(i, split), first + u32(i), second + u32(i))
    check("control: forgetting to subtract the split in the second page", translated,
          z3.ZeroExt(33, mutated_route) == physical_byte, z3.sat)


def main():
    check_source_contracts()
    print(f"Source contracts matched. Z3 {z3.get_version_string()}", flush=True)
    prove_spans()
    prove_page_routing()


if __name__ == "__main__":
    main()
