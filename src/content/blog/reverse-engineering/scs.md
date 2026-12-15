---
title: "Agnostic Devirtualization via Semantic Cut Specialization"
description: "scs devirtualizes ARM64 binaries protected by VMProtect 3.12 and Code Virtualizer 4.0 with one unchanged pipeline: partial evaluation of the interpreter, semantic cuts on symbolic jumps, and observational quotienting back to recompilable C."
date: 2026-12-14
tags: [reverse-engineering, devirtualization, arm64]
categories: [Reverse Engineering]
draft: false
---

`scs` devirtualizes ARM64 binaries protected by commercial code virtualizers without protector-specific rules, handler signatures, or VM architecture models. Running the same pipeline unchanged against **VMProtect 3.12** and **Code Virtualizer 4.0.1.0 (DOLPHIN64 ARM Black)** recovers recursive functions (including nested loops, pointer arithmetic, and self-calls) back to recompilable C in fractions of a second.

# Results

Both test binaries are statically linked AArch64 ELF executables built from the same C source (`quick_sort`, `print_array`, `main`). In both protectors, the original `.text` section keeps its layout and each protected function is replaced with a jump into the added VM segments. Every devirtualized function is differentially checked against the protected binary executed natively.

| Target | Function | Original | Instructions Walked | Devirtualized Output | `scs` Runtime |
| :--- | :--- | ---: | ---: | ---: | :--- |
| **VMProtect 3.12** | `quick_sort` | 152 B | 195,221 | 232 B | 0.27 s (0.20 s in Z3, 14 cuts) |
| **VMProtect 3.12** | `print_array` | 176 B | 75,495 | 212 B | 0.01 s |
| **VMProtect 3.12** | `main` | 1,504 B | 3,347,309 | 848 B | 0.14 s |
| **Code Virtualizer 4.0** | `quick_sort` | 188 B | 15,692 | 352 B | < 0.01 s |
| **Code Virtualizer 4.0** | `print_array` | 220 B | 29,632 | 212 B | 0.01 s |

# How It Works

```mermaid
flowchart TD
  MC[machine code] --> SP[specialize: run it symbolically from the entry]
  SP --> J{next jump?}
  J -->|constant| SP
  J -->|expression| CUT[semantic cut: find the few bits that decide it]
  CUT -->|one case per value| SP
  SP -->|fixpoint reached| RC[residual C: one block per context]
  RC --> Q[quotient: merge equivalent blocks, drop dead state]
  Q --> OUT[readable C]
```

## 1. Specialization: Deciding What Folds

A virtualized function computes `I(B, x)`: an interpreter `I` applied to static data `B` (bytecode, handler tables, keys) and the function's real inputs `x`. Devirtualizing it means specializing `I` with respect to `B`, which is the first Futamura projection (see [References](#references)). The hard part of any partial evaluator is binding time: deciding which values are static and may be folded. Existing devirtualizers make that decision with protector-specific knowledge such as handler patterns, a located virtual program counter (VPC), or configured memory ranges. `scs` makes it structurally.

* **Entry state.** The image is mapped at its link address and the stack pointer is concrete. General-purpose registers, results of calls to routines that are not walked, and environment reads are fresh symbols. Everything in the read-only image is a constant, so bytecode pointers, handler tables and initial keys are concrete from the first instruction. Packed or lazily decrypted handlers need no special case: the decryptor reads only image data, so it folds, and `scs` lifts whatever bytes it produced. Nothing is executed natively.
* **Structural binding time.** Every value is a hash-consed bit-vector term over the input symbols. A term with no free symbols is static and is folded to a constant; anything else is dynamic. The interpreter's fetch, decode and dispatch therefore disappear, and what depends on run-time inputs (loads, stores, calls, arithmetic) is emitted as residual code. Integrity and self-checksum code reads only image bytes, so it folds too.
* **Guess-and-verify promotion.** Obfuscators produce terms that mention symbols but are constant, such as `(x | k) - (x & k) - (x ^ k) + c` and opaque predicates. When such a term is used as a control target, a memory address, or a value stored to a concrete address, `scs` evaluates it on random assignments. If every result agrees on some `c`, one SMT query checks `e ≠ c`. Only UNSAT promotes the term to `c`; SAT keeps it dynamic and saves the model as a future sample. A timeout also keeps it dynamic, so a hard query costs precision and never coverage.
* **Contexts keyed on read paths.** The unit of specialization is a superblock: native code followed through direct jumps and folded branches until an exit that is not constant. While specializing one, `scs` records its read path, the static registers and concrete addresses it consulted and the values it found, in order. Contexts at a program point form a trie over read paths, and an incoming state is looked up by walking the trie with its own values. On a dispatcher VM the read path at a handler entry is effectively the VPC and key registers; on a threaded VM it is the encoded next-handler state. The key is discovered, never located.
* **Joins and widening.** When a state reaches an existing context, slots that disagree become dynamic. If a weakened slot was read or written by the block, the block is specialized again and its successors receive the weaker state; otherwise only its out-edges are patched. Each slot moves from static to dynamic at most once per context, so exploration reaches a fixpoint. A loop counter would still create one context per iteration, so when more than six contexts under the same read prefix differ in a single slot, that slot is widened and the already-specialized peeled iterations are removed. The protected program's own loops then close.

## 2. Semantic Cuts: Turning Symbolic Jumps into Branches

When a superblock's exit target is still a term over inputs, the guest's branch condition is hidden somewhere inside it. A VM encodes "branch if less than" as arithmetic that selects the next bytecode address, often through an MBA multiplexer. `scs` does not simplify that expression or locate the VPC. It finds the few bits the target actually depends on.

* **Minimum-width vertex cut.** Take the DAG of the target term's backward slice, with the input symbols as sources and the target as the sink. A cut is a set of internal nodes that every path from an input to the target passes through; its width is the sum of their bit widths. `scs` picks a minimum-width cut and breaks ties toward 1-bit nodes, because comparison results and extracted flags are where a guest condition becomes a single bit, however the VM encodes the next VPC afterwards. Cutting at internal nodes is what matters: `x > 5` depends on most bits of `x` but passes through one 1-bit node, and `sha256(x) == H` passes through one 1-bit node whose dependence on the input random sampling would never detect.
* **Sufficient by construction.** Replace each cut node with a fresh symbol of the same width. A vertex cut of the full DAG interrupts every path from the inputs, so the rewritten target has no input symbols left and is a function of the cut values alone. No solver is involved.
* **Dead-edge pruning.** Obfuscators add operand edges that are syntactically present but semantically irrelevant, such as `+ g(x) - g(x)` with an opaque `g`, to force the cut through wide nodes. If the cut is wider than 10 bits, `scs` perturbs each operand edge on random inputs and provisionally drops edges that never change the target; an edge into a 1-bit node is never dropped, because a point function looks dead to sampling. A cut of the pruned DAG is no longer sufficient by construction, so it is checked by self-composition: the two-copy query `∃ X1, X2, b. t'(b, X1) ≠ t'(b, X2)` must be UNSAT. The comparison node has been replaced by a free bit, so a hash below it never reaches the solver, and the solver is never asked to invert anything.
* **Enumeration and case split.** Each assignment of the cut gives a concrete target, so enumerating all 2<sup>width</sup> assignments yields every realizable successor (and possibly some infeasible ones). The residual code branches on the cut value, and on each edge every sub-term that is a function of the cut alone is replaced by its value under that case. The original program's control flow reappears as native branches. Two additions extend this: a term that passes through a node of at most four bits carries its value set across superblock boundaries, as an interpreter's flags register does; and a load whose address is dynamic but provably lands in read-only data is split by cases over its address, which handles bytecode and handler tables indexed by values that depend on a guest condition.
* **Order of operations.** The cut is tried before promotion. A guest condition that is almost always false looks constant to random sampling, and trying promotion first would leave only the solver between it and a wrongly folded branch. If no cut within the width bound exists and promotion fails, `scs` falls back to enumerating target values with blocking clauses, up to 64 values; past that the target is reported as unresolved.

```text nofold
ResolveTarget(t), as implemented

input : exit-target term t; DAG G of its backward slice; sources X
output: (T, C) with T a set of (target v, assignments A_v) | Unresolved
 1  if FreeSymbols(t) = ∅ then return ({(Eval(t), {∅})}, ∅)
 2  if every symbol of t has a value set then return product of the sets
 3  C ← MinWidthVertexCut(G, X, t)          ▹ weight = bit width, ties to 1 bit
 4  if width(C) > K then
 5      G' ← PruneDeadEdges(G, t)           ▹ sampled; never into a 1-bit node
 6      C ← MinWidthVertexCut(G', X, t)
 7      t' ← t[ c ↦ fresh b_c for c ∈ C ]
 8      if width(C) > K or SMT(∃ X1, X2, b. t'(b,X1) ≠ t'(b,X2)) ≠ UNSAT then C ← none
 9  if C ≠ none then
10      T ← ∅; t' ← t[ c ↦ fresh b_c for c ∈ C ]
11      for a ∈ Assignments(C) do v ← Eval(t'(a, ρ0)); T[v] ← T[v] ∪ {a}
12      return (T, C)
13  if Promote(t) = Const(c) then return ({(c, {∅})}, ∅)   ▹ guess-and-verify
14  return EnumerateWithBlocking(t, M)      ▹ Unresolved beyond M values
```

As an example, take a guest `if (x > 5) return A; else return B;` behind a stack VM whose conditional-branch handler computes the next VPC with an MBA multiplexer. The opcode decode `((x | 0x5A) - (x & 0x5A) - (x ^ 0x5A)) + 0x17` is promoted to `0x17` with one query. The slice of the next VPC runs `sub x, 5 → ZF, SF, OF → le → MBA mux → vpc'`, and the cut candidates have widths 1 (`le`), 3 (the flags) and 64 (`x`), so `scs` picks `le`. Enumerating it gives two concrete handler addresses, each successor is specialized with `le` fixed, and the quotient later re-synthesizes the flag arithmetic as one comparison. Replacing `x > 5` with `sha256(x) == H` changes only the cut step: the cut is the 1-bit equality node, and the hash never reaches the solver.

## 3. Calls, Recursion, and the Observational Quotient

* **Recursion as a self-call.** A function that calls itself from inside interpreted code never passes its own entry address again, so there is no call instruction to see. Left alone, the specializer unrolls the recursion level by level, and the 152-byte `quick_sort` came out at about 45 KB. Instead, `scs` remembers the state at the function's first run-time decision as a pattern over the entry registers. When another superblock of the same function reaches that point in a state that matches the pattern with a frame of its own below the current one, a new activation has begun, and the block ends in a call of the function itself with the matched terms as arguments. The match is checked again at the fixpoint and by replay; a call that no longer holds is specialized again without it.
* **Call-site variants.** States that agree on everything a block reads are merged, which can make a caller's array dynamic when two activations of a routine like `print_array` meet. Slots holding different pointers into read-only memory, usually return addresses, are therefore kept in the key. This is call-site sensitivity without locating calls, bounded at four values per slot and two such slots per context.
* **Routines that are not walked.** An import or an address boundary is a call with an unknown body. Without knowledge, every argument register might be passed and every reachable stack slot written, and on the sample one stale scratch pointer at a single `printf` made seven array elements dynamic. Routines with C library names therefore use their standard prototype and effects, reading the format string when it is static.
* **Calls that may write the program's data.** Any other callee may read and write writable image data. Tracked bytes are written back to memory before such a call and read from memory after it. Code Virtualizer needed this: its interpreter keeps state in a pool of 32 context records in writable data, and a recursive call takes another one. After a `ret`, the link register is known to hold the return address; Code Virtualizer's code reads it.
* **The observational quotient.** The output stage does not simplify the residual. It decides what can be observed and writes that down from scratch. The residual is treated as a reactive system whose events are calls to routines that are not walked, accesses to memory that is not the function's own stack, and the return value; two programs with the same events on every input are the same program. Liveness is tested semantically, by evaluating a node's events on pairs of random inputs that differ in one register or slot, so state that only feeds interpreter bookkeeping is dead however many terms mention it. Single-predecessor chains are composed, and nodes are merged by Moore partition refinement on canonical signatures. Each remaining term is replaced by the smallest expression found by bottom-up enumeration, accepted only after an SMT equivalence check, which is how a guest comparison's virtual flag arithmetic comes out as one `<`. If no stack address is ever a value, slots become variables, and self-call arguments the function never uses are dropped.

The residual graph over-approximates the guest's control flow under stated assumptions, such as provenance disjointness between stack, image and symbolic pointers, and C library prototypes for routines that are not walked. If any bound is hit, the corresponding edge traps in the output instead of computing a wrong result. Every devirtualized function is also replay-checked against concrete execution of the protected code.

# Sample 1: VMProtect 3.12 (`quick_sort`)

**Before** (`sample-c/sample`, unprotected, 152 bytes, Hex-Rays):

```c nofold
void __fastcall quick_sort(int *a, __int64 lo, __int64 hi)
{
  int v5; // w9
  int v6; // w8
  __int64 v7; // x9
  __int64 v8; // x21
  int v9; // w10
  int v10; // w11

  if ( lo < hi )
  {
    do
    {
      v6 = a[hi];
      v7 = lo;
      v8 = lo;
      do
      {
        v9 = a[v7];
        if ( v9 < v6 )
        {
          v10 = a[v8];
          a[v8++] = v9;
          a[v7] = v10;
        }
        ++v7;
      }
      while ( v7 < hi );
      v5 = a[v8];
      a[v8] = a[hi];
      a[hi] = v5;
      quick_sort(a, lo, v8 - 1);
      lo = v8 + 1;
    }
    while ( v8 + 1 < hi );
  }
}
```

**After** (devirtualized, 195,221 instructions walked in 0.27 s, 232 bytes, Hex-Rays):

```c nofold
__int64 __fastcall scs_quick_sort(__int64 result, __int64 a2, __int64 a3)
{
  __int64 v3; // x20
  int v4; // w8
  int v6; // w9
  __int64 v7; // x3
  __int64 v8; // x21
  bool v9; // nf
  bool v10; // vf
  int *v11; // x22
  int v12; // w10
  __int64 v13; // x10
  int v14; // w11

  v3 = result;
  if ( a2 < a3 )
  {
    v4 = *(_DWORD *)(result + 4 * a3);
    v6 = *(_DWORD *)(result + 4 * a2);
    v7 = a2;
    v8 = a2;
    v10 = __OFSUB__(v6, v4);
    v9 = v6 - v4 < 0;
    if ( v6 >= v4 )
      v6 = 0;
    if ( v9 != v10 )
      goto LABEL_13;
    while ( 1 )
    {
      while ( ++a2 < a3 )
      {
        v6 = *(_DWORD *)(v3 + 4 * a2);
        if ( v6 < v4 )
          goto LABEL_13;
      }
      v11 = (int *)(v3 + 4 * v8);
      v12 = *v11;
      *v11 = *(_DWORD *)(v3 + 4 * a3);
      *(_DWORD *)(v3 + 4 * a3) = v12;
      result = scs_quick_sort(v3, v7, v8 - 1, 0, 0, 0, 0, 0);
      a2 = v8 + 1;
      if ( v8 + 1 >= a3 )
        return result;
      v4 = *(_DWORD *)(v3 + 4 * a3);
      v7 = v8 + 1;
      v6 = v11[1];
      ++v8;
      if ( v6 < v4 )
      {
LABEL_13:
        v13 = 4 * v8++;
        v14 = *(_DWORD *)(v13 + v3);
        *(_DWORD *)(v13 + v3) = v6;
        *(_DWORD *)(v3 + 4 * a2) = v14;
      }
    }
  }
  return result;
}
```

* **232 bytes (58 AArch64 instructions):** Recovers the exact Lomuto partition structure: signed partition scan, swap at `LABEL_13`, pivot swap, recursive self-call for the left partition, and tail-loop continuation for the right partition.

# Sample 2: Code Virtualizer 4.0.1.0 (`quick_sort`)

**Before** (markers present, unprotected, 188 bytes, Hex-Rays):

```c nofold
void __fastcall quick_sort(int *a, __int64 lo, __int64 hi)
{
  int v3; // w8
  __int64 v4; // x9
  __int64 v5; // x21
  int v6; // w10
  int v7; // w11
  int v8; // w9

  if ( lo < hi )
  {
    v3 = a[hi];
    v4 = lo;
    v5 = lo;
    do
    {
      v6 = a[v4];
      if ( v6 < v3 )
      {
        v7 = a[v5];
        a[v5++] = v6;
        a[v4] = v7;
      }
      ++v4;
    }
    while ( hi != v4 );
    v8 = a[v5];
    a[v5] = a[hi];
    a[hi] = v8;
    quick_sort(a, lo, v5 - 1);
    quick_sort(a, v5 + 1, hi);
  }
}
```

**After** (devirtualized, 15,692 instructions walked in < 0.01 s, 352 bytes, Hex-Rays):

```c nofold
__int64 __fastcall scs_quick_sort(__int64 a1, __int64 a2, __int64 a3)
{
  __int64 v5; // x22
  __int64 v6; // x23
  __int64 v7; // x24
  unsigned int v8; // w9
  __int64 v9; // x21
  unsigned int v10; // w8
  __int64 v11; // x9
  unsigned int v12; // w11
  unsigned int *v13; // x10
  unsigned int v14; // w13
  __int64 v15; // x11
  unsigned int *v16; // x12
  unsigned int v17; // t1
  unsigned int *v18; // x10
  unsigned int v19; // t1
  int v20; // w10

  if ( a2 < a3 )
  {
    v5 = a3 - 1;
    v6 = a1 + 4;
    v7 = 4 * a3;
    while ( 1 )
    {
      v10 = *(_DWORD *)(a1 + 4 * a3);
      v11 = a2;
      v12 = *(_DWORD *)(a1 + 4 * a2);
      v9 = a2;
      if ( v12 >= v10 )
        goto LABEL_12;
LABEL_6:
      v13 = (unsigned int *)(a1 + 4 * v9);
      v14 = *v13;
      *v13 = v12;
      *(_DWORD *)(4 * v11 + a1) = v14;
      if ( v11 != v5 )
        break;
LABEL_3:
      v8 = v13[1];
      v13[1] = *(_DWORD *)(a1 + v7);
      *(_DWORD *)(a1 + v7) = v8;
      scs_quick_sort(a1, a2, v9++, 0, 0, 0, 0, 0);
LABEL_4:
      a2 = v9 + 1;
      if ( v9 + 1 >= a3 )
        return a1;
    }
    v15 = 0;
    v16 = (unsigned int *)(v6 + 4 * v11);
    while ( v10 > *v16 )
    {
      v17 = v13[1];
      ++v13;
      ++v15;
      *v13 = *v16;
      *v16++ = v17;
      if ( v5 - v11 == v15 )
      {
        v9 += v15;
        goto LABEL_3;
      }
    }
    v9 += v15 + 1;
    v11 += v15 + 1;
LABEL_12:
    v18 = (unsigned int *)(v6 + 4 * v11);
    while ( v5 != v11 )
    {
      v19 = *v18++;
      v12 = v19;
      ++v11;
      if ( v10 > v19 )
        goto LABEL_6;
    }
    v20 = *(_DWORD *)(4 * v9 + a1);
    *(_DWORD *)(4 * v9 + a1) = *(_DWORD *)(a1 + v7);
    *(_DWORD *)(a1 + v7) = v20;
    scs_quick_sort(a1, a2, v9 - 1, 0, 0, 0, 0, 0);
    goto LABEL_4;
  }
  return a1;
}
```

* **Signedness bug in Code Virtualizer 4.0.1.0:** The recovered comparisons (`v12 >= v10`, `v10 > *v16`) are `unsigned int`, whereas the original `quick_sort` compares signed `int`. **That is not a recovery error**! Code Virtualizer 4.0.1.0 demo mis-virtualizes the signed comparison as unsigned, causing the protected binary itself to misorder negative numbers. `scs` reproduces the protected binary's actual semantics, and differential testing against the protected function executed natively passes.

# Build & Protection Settings

**Compiler:**

```sh
zig cc -target aarch64-linux-musl -O2 -g -static -fno-pie # image base 0x1000000
```

**VMProtect 3.12.0.2903:**

* Virtualization: **On** | Mutation: **Off** | Packing: **Off**

**Code Virtualizer 4.0.1.0 (ARM64 demo, `VirtualizerArm64_console.exe`):**

* VM: `DOLPHIN64 ARM (Black)`, 1 CPU
* Placement: New section (stealth area off)
* Scope: `VIRTUALIZER_START` / `VIRTUALIZER_END` around `quick_sort`, `print_array`, and `main`
* Disabled: compression, ANSI/Unicode string encryption, entry-point obfuscation, debug-info removal, relocation stripping, hardware stack protection

**Binary Footprint:**

| Binary | Unprotected | Protected | What the Protector Added |
| :--- | ---: | ---: | :--- |
| `sample_vmp` | 1,435,008 B | 2,794,176 B | 4 segments: 1,133,972 B + 210,048 B code; 227 B + 16,208 B data |
| `sample_cv` | 1,435,464 B | 2,119,040 B | 2 segments: 409,600 B code; 262,144 B data (524,288 B in memory) |

# References

## Algorithmic and Theoretical Foundations

* **Partial evaluation, the first Futamura projection, and "The Trick":** Y. Futamura, [*Partial Evaluation of Computation Process: An Approach to a Compiler-Compiler*](https://doi.org/10.1023/A:1010095604496) (1971, reprinted 1999); N. D. Jones, C. K. Gomard, and P. Sestoft, [*Partial Evaluation and Automatic Program Generation*](https://www.itu.dk/~sestoft/pebook/) (1993).
* **Under-constrained symbolic starting state:** P. Godefroid, [*Micro execution*](https://www.microsoft.com/en-us/research/publication/micro-execution/) (ICSE 2014); D. A. Ramos and D. Engler, [*Under-constrained symbolic execution*](https://www.usenix.org/conference/usenixsecurity15/technical-sessions/presentation/ramos) (USENIX Security 2015).
* **Self-composition (two-copy sufficiency check for pruned cuts):** G. Barthe, P. R. D'Argenio, and T. Rezk, [*Secure Information Flow by Self-Composition*](https://dblp.org/rec/conf/csfw/BartheDR04) (IEEE CSFW 2004).
* **Constraint-free target enumeration with blocking clauses:** Sudhir et al., [*Pushan*](https://arxiv.org/abs/2603.18355) (NDSS 2027, to appear).
* **Moore partition refinement (quotient minimization):** R. Paige and R. E. Tarjan, [*Three Partition Refinement Algorithms*](https://doi.org/10.1137/0216062) (SIAM J. Computing, 1987).
* **Bisection-based cut refinement (proposed in an earlier revision, not implemented):** A. Zeller and R. Hildebrandt, [*Simplifying and Isolating Failure-Inducing Input*](https://doi.org/10.1109/32.988498) (delta debugging, IEEE TSE 2002).

## Tools, Libraries, and Infrastructure

* **[Capstone](https://www.capstone-engine.org/):** AArch64 instruction decoding.
* **[Z3](https://github.com/Z3Prover/z3):** SMT solving for constant promotion, pruned-cut verification, self-call matching, and quotient re-synthesis.
* **[Unicorn](https://www.unicorn-engine.org/):** per-instruction differential testing and co-simulation of the AArch64 lifter.
* **[IDA Pro 9.5](https://hex-rays.com/ida-pro) (Hex-Rays 9.5.0.261001):** headless decompilation listings.
* **[Clang](https://clang.llvm.org/):** compiling the AArch64 test binary and the devirtualized C output (`-O2`).
* **Python:** [`sorted()`](https://docs.python.org/3/library/functions.html#sorted) reference oracle for differential checks.
* **[Wine](https://www.winehq.org/)** and **[Box64](https://github.com/ptitSeb/box64):** running the Windows Code Virtualizer ARM64 demo in an arm64 Linux container.
* **[VMProtect](https://vmpsoft.com/)** (VMProtect Software, v3.12) and **[Code Virtualizer](https://www.oreans.com/codevirtualizer.php)** (Oreans Technologies, v4.0.1.0 ARM64 demo): the evaluated protectors.

## Prior Devirtualizers and Related Work

* **Static lift-and-fold and constraint-free devirtualizers:** [SATURN](https://arxiv.org/abs/1909.01752) (P. Garba and M. Favaro), [Mergen](https://github.com/NaC-L/Mergen) (NaC-L), [Dna](https://github.com/Colton1skees/Dna) (C. Skees), [MogVMP](https://github.com/eversinc33/MogVMP) (eversinc33), [BLARE2](https://back.engineering/blare) (Aftermath Labs / Back Engineering), and [Pushan](https://arxiv.org/abs/2603.18355) (Sudhir et al.).
* **Handler-recognition and VPC-based tools:** R. Rolles, [*Unpacking Virtualization Obfuscators*](https://static.usenix.org/events/woot09/tech/full_papers/rolles.pdf) (WOOT 2009); [VTIL](https://github.com/vtil-project/VTIL-Core) / [NoVMP](https://github.com/can1357/NoVmp) (C. Bölük); Rotalumé, M. Sharif et al., [*Automatic Reverse Engineering of Malware Emulators*](https://dblp.org/rec/conf/sp/SharifLGL09) (IEEE S&P 2009); and J. Kinder, [*Towards Static Analysis of Virtualization-Obfuscated Binaries*](https://doi.org/10.1109/WCRE.2012.16) (WCRE 2012).
* **Trace, taint, and symbolic devirtualizers:** K. Coogan et al., [*Deobfuscation of Virtualization-Obfuscated Software*](https://doi.org/10.1145/2046707.2046739) (CCS 2011); B. Yadegari et al., [*A Generic Approach to Automatic Deobfuscation of Executable Code*](https://www.ieee-security.org/TC/SP2015/papers-archived/6949a674.pdf) (IEEE S&P 2015); VMHunt, D. Xu et al. ([CCS 2018](https://doi.org/10.1145/3243734.3243827)); J. Salwan et al., [*Symbolic Deobfuscation: From Virtualized Code Back to the Original*](https://doi.org/10.1007/978-3-319-93411-2_17) (DIMVA 2018); [Thalium](https://blog.thalium.re/posts/llvm-powered-devirtualization/); [hackyboiz](https://hackyboiz.github.io/); and VMPredator, Kim, Lee, and Cho ([arXiv](https://arxiv.org/abs/2605.30902)).
* **Synthesis and MBA deobfuscation:** [Syntia](https://github.com/RUB-SysSec/syntia) (T. Blazytko et al.), [Xyntia](https://github.com/binsec/xyntia) (G. Menguy et al.), [MBA-Blast](https://www.usenix.org/conference/usenixsecurity21/presentation/liu-binbin) (B. Liu et al.), [SiMBA](https://github.com/DenuvoSoftwareSolutions/SiMBA) / [GAMBA](https://arxiv.org/abs/2305.06763) (B. Reichenwallner and P. Meerwald-Stadler), [CoBRA](https://blog.trailofbits.com/2026/04/03/simplifying-mba-obfuscation-with-cobra/) and [Remill](https://github.com/lifting-bits/remill) (Trail of Bits), [`egg`](https://egraphs-good.github.io/) (M. Willsey et al.), and [Bitwuzla](https://bitwuzla.github.io/) (A. Niemetz and M. Preiner).
* **Obfuscation and anti-analysis literature:** [Loki](https://www.usenix.org/conference/usenixsecurity22/presentation/schloegel) (M. Schloegel et al.), S. Banescu et al., [*Code Obfuscation Against Symbolic Execution Attacks*](https://doi.org/10.1145/2991079.2991114) (ACSAC 2016), M. Ollivier et al., [*How to Kill Symbolic Deobfuscation for Free*](https://doi.org/10.1145/3359789.3359812) (ACSAC 2019), [X-Force](https://usenix.org/node/184514) (F. Peng et al.), SaMBA, A. Kalysch et al., [*VMAttack*](https://doi.org/10.1145/3098954.3098995) (ARES 2017), [CodeDefender](https://codedefender.io/) / Tether, Zhang et al., M. Li et al., `fprem-anti-emulation` (packmad), and asmMBA.
