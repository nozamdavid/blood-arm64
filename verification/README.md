# Symbolic memory verification

Run the solver and Blood tests from the repository root.

```sh
uv run --with z3-solver==4.16.0.0 python verification/prove_memory.py
blood test arm64 -k 'proof boundary'
```

Python can also run the script directly in any environment with the pinned
`z3-solver` dependency. The solver searches for counterexamples to each claim in
quantifier-free bitvector logic. Each claim must be `UNSAT` and each deliberately
incorrect variant must be `SAT`. A query that exceeds 180 seconds, returns
unknown, or gives an unexpected result fails the command.

## Properties checked

| Production code | Symbolic domain and property |
| --- | --- |
| [`tick`, `execute_word` and `validate_span`](../arm64/memory.blood) | All unsigned 64-bit bases, lengths, addresses and positive widths. The entry guard admits precisely equal-length mappings whose mathematical half-open end is at most 2⁶⁴. Within a valid mapping the span guard accepts precisely the requests whose widened interval is contained in the mapping. A symbolic loop index proves that every permission check is in bounds and names the requested address without overflow. A symbolic mapped byte proves coverage in the other direction. A separate query checks all 256 permission masks for each access kind. |
| [`memory`](../linuxcpu/run.blood) and [`translate`](../linuxcpu/mmu.blood) | All low-48-bit virtual starts, transfer lengths 1 through 64, and byte positions in the transfer. The router requests exactly the pages covering the span. On a crossing, the second address is the next page start and the translation ceiling rejects a transfer that leaves the low-48-bit range. Given successful translations and a valid u32 RAM size, both RAM loops route every byte to the translated page offset without wrapping or leaving RAM. The two frame bases can be noncontiguous or equal. |

The model uses Blood-sized bitvectors for the implementation and 65-bit
arithmetic for the reference endpoints and addresses. The script checks the
relevant source fragments before running the handwritten translation. The
routing fragments can be inline in `memory` or in `access_ram`, provided
`memory` passes the verified preflight values to it. Source changes can require
updating the checks and reviewing the translation together.

## Negative controls and executable boundaries

- Requiring the exclusive mapping endpoint to fit in u64 loses valid mappings
  whose last byte is at `u64.MAX`.
- Adding the offset and width in u64 before comparing with the mapping length
  can accept a wrapped transfer.
- Translating the second page when `n == split` requests an unnecessary page.
- Reusing the full transfer index on the second page routes to the wrong byte.

The solver prints a concrete counterexample for each mutation. The Blood tests
call `execute_word` with an eight-byte mapping at `u64.MAX - 7`. They check
successful retirement, a denied final byte, an invalid mapping, and an overrun.
They also check that paired loads and stores leave CPU and memory unchanged
when the second element wraps to address zero and faults.

For a source-level control in a disposable copy, change `offset > perms.len() - width`
in `validate_span` to `offset >= perms.len() - width`. The solver runner rejects
the source change, and both Blood tests fail because the first transfer ending
at the mapping boundary is rejected too early.

## Assumptions and limits

The span theorem concerns the bounds gate after any alignment check. It
assumes a nonzero request width and ordinary Blood `0..width` iteration. The
permission result follows by applying the bit predicate to each byte visited
by that loop. The model omits caller decoding and alignment policy.

The routing theorem assumes the caller supplies the complete transfer length.
It uses the translator contract that a successful page translation supplies a
frame within RAM and that cached frames satisfy the same condition. It covers
byte addresses for both routing loops. Instruction retry, aliased writes,
page-table walking, cache validity, concurrent memory changes, and host RAM
effects are outside the model.

The source checks link the model to the inspected arithmetic and control-flow
fragments. They are textual checks, with Blood semantics and their translation
into bitvectors in the trusted base alongside Z3. The Blood tests cover concrete
execution, including checked arithmetic and retirement, at the stated boundary.
