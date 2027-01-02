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

```d2 {alt="Pipeline from machine code through specialization and quotienting to readable C"}
mc: machine code {class: start}
sp: "specialize: run it\nsymbolically from the entry"
jump: "next jump?" {class: cond}
cut: "semantic cut: find the\nfew bits that decide it"
rc: "residual C:\none block per context"
quot: "quotient: merge equivalent\nblocks, drop dead state"
out: readable C {class: end}

mc -> sp -> jump
sp <- jump: constant
jump -> cut: expression
sp <- cut: one case per value
sp -> rc: fixpoint reached
rc -> quot -> out
```

## 1. Specialization: Deciding What Folds

A virtualized function computes `I(B, x)`: an interpreter `I` over static data `B` (bytecode, handler tables, keys) and real inputs `x`. Devirtualizing it means specializing `I` to `B`, the first Futamura projection (see [References](#references)). The hard part is deciding what is static. Other devirtualizers use protector-specific knowledge for that; `scs` decides structurally.

* **Entry state.** The image is mapped at its link address with a concrete stack pointer. Registers, results of calls that are not walked, and environment reads are symbols. Read-only image bytes are constants, so bytecode and handler tables fold from the first instruction, and so does a decryptor that only reads image data.
* **Structural binding time.** A term with no symbols is static and folds, so the fetch, decode and dispatch loop disappears. Everything else is emitted as residual code.
* **Guess-and-verify promotion.** For terms that mention symbols but are constant, such as `(x | k) - (x & k) - (x ^ k) + c` or opaque predicates, `scs` samples random inputs. If all results agree on `c`, one SMT query checks `e ≠ c`, and only UNSAT promotes it. A timeout keeps the term dynamic.
* **Read-path contexts.** A context is keyed on the static values its superblock actually read, stored in a trie. On a dispatcher VM that is effectively the VPC and key registers; on a threaded VM, the next-handler state. The key is discovered, never located.
* **Joins and widening.** Slots that disagree at a join become dynamic, and a block is re-specialized only if it touched a weakened slot. A slot that differs across more than six contexts under the same read prefix, like a loop counter, is widened and its peeled iterations are removed, so the guest's loops close.

Promotion of a dynamic term `e` used as a target, address or stored value:

```d2 {alt="How a term is promoted to a constant: random evaluation, then an SMT check"}
e: term e {class: start}
free: "free symbols?" {class: cond}
fold: fold to constant {class: good}
eval: "evaluate on\nrandom inputs"
same: "all results equal c?" {class: cond}
smt: "SMT: e ≠ c"
prom: promote to c {class: good}
dyn: keep dynamic {class: end}
model: "keep dynamic, save\nmodel as a sample" {class: end}

e -> free
free -> fold: none
free -> eval: some
eval -> same
same -> smt: yes
same -> dyn: no
smt -> prom: UNSAT
smt -> dyn: timeout
smt -> model: SAT
```

Contexts at one program point, keyed by what the block read. Two arrivals at a branch handler with different VPCs get different contexts:

```d2 {alt="One handler entry pc split into two contexts by vpc"}
direction: right
pc: handler entry pc {class: start}
v1: "vpc = 0x1F72"
v2: "vpc = 0x1FAA"
k1: "key = k0"
k2: "key = k0"
c1: context 1 {class: end}
c2: context 2 {class: end}

pc -> v1 -> k1 -> c1
pc -> v2 -> k2 -> c2
```

## 2. Semantic Cuts: Turning Symbolic Jumps into Branches

When an exit target is still a term over inputs, the guest's branch condition is buried inside it, often behind an MBA multiplexer. `scs` finds the few bits the target depends on instead of simplifying the expression.

* **Minimum-width vertex cut.** Over the target's backward-slice DAG, `scs` finds the narrowest set of internal nodes that separates the inputs from the target, preferring 1-bit nodes. `x > 5` and `sha256(x) == H` each pass through a single 1-bit node.
* **Sufficient by construction.** Replacing the cut nodes with fresh symbols leaves no input in the target, so it is a function of the cut alone. No solver is needed.
* **Dead-edge pruning.** If the cut is wider than 10 bits, edges that never change the target under sampling are dropped (never into a 1-bit node), and the new cut is proved with the self-composition query `∃ X1, X2, b. t'(b, X1) ≠ t'(b, X2)`. The solver is never asked to invert a hash.
* **Enumeration.** Each cut assignment gives a concrete target. The residual branches on the cut, and everything determined by it is substituted on each edge, so the guest's control flow comes back as native branches. Small value sets carry across blocks, and loads from read-only tables are split by address.
* **Cut before promotion.** A condition that is rarely true looks constant to sampling, so the cut is tried first. If both fail, `scs` enumerates up to 64 targets with blocking clauses.

```text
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

For `if (x > 5)` behind an MBA branch handler, the slice runs `sub x, 5 → flags → le → mux → vpc'`. The cut candidates are 1, 3 and 64 bits wide, so `scs` picks `le`, enumerates two handler addresses, and specializes each with `le` fixed.

```d2 {alt="Slice of the next vpc, with the cut at the 1-bit le node"}
direction: right
x: "x\n64 bits" {class: start}
sub: "sub x, 5"
flags: "ZF, SF, OF\n3 bits"
le: "le\n1 bit" {
  class: bad
  style.stroke-width: 3
}
mux: MBA mux
key: "VM key,\nhandler table"
next: next vpc {class: end}

x -> sub -> flags -> le -> mux
key -> mux
mux -> next
```

The narrowest cut is `le`. Enumerating it turns the computed jump into a native branch:

```d2 {alt="A superblock branching on le to two specialized handlers, or a trap"}
direction: right
b: superblock {class: start}
le: {class: cond}
h1: "handler @ 0x1F72\nle = 0, specialized"
h2: "handler @ 0x1FAA\nle = 1, specialized"
trap: trap {class: bad}

b -> le
le -> h1: 0
le -> h2: 1
le -> trap: any other value {style.stroke-dash: 4}
```


## 3. Calls, Recursion, and the Observational Quotient

* **Recursion as a self-call.** Interpreted recursion never re-enters the function's address, so the specializer would unroll it (the 152-byte `quick_sort` grew to about 45 KB). `scs` instead matches the state at the function's first run-time decision against the entry state shifted by a frame, and emits a call of the function itself.
* **Calls.** Contexts keep return addresses in the key, which gives call-site sensitivity without locating calls. Routines that are not walked but have C library names use their standard prototypes. Other callees may write the program's data, which Code Virtualizer needs because it keeps interpreter state in a pool of context records.
* **Observational quotient.** The output stage doesn't simplify the residual; it rewrites what can be observed. Events are external calls, non-stack memory accesses and the return value. State that can't affect an event is dropped, equivalent blocks are merged by partition refinement, and each remaining term is re-synthesized as the smallest SMT-verified expression, which is how a VM's flag arithmetic comes out as one `<`.

Without and with self-call recognition:

```d2 {alt="Unrolled recursion levels compared with a recognized recursive call"}
unrolled: Unrolled {
  l0: level 0 {class: start}
  l1: level 1
  l2: level 2
  more: "... (about 45 KB)" {class: bad}
  l0 -> l1 -> l2 -> more
}
recognized: Recognized {
  body: quick_sort body {class: start; elk-layer-constraint: first}
  call: "call quick_sort(a, lo, p - 1)" {class: good}
  body -> call: "state matches entry,\none frame down"
  call -> body
}
```

The output stage, from residual graph to C:

```d2 {alt="Quotienting steps from the residual graph to C, one function per root"}
direction: right
g: "residual\ngraph" {class: start}
l: "liveness by\ntwo-copy testing"
c: "compose\nchains"
m: "merge by\npartition refinement"
s: "re-synthesize terms,\nSMT-checked"
f: "frame-free slots\nbecome variables"
o: "C, one function\nper root" {class: end}

g -> l -> c -> m -> s -> f -> o
```


The result over-approximates the guest's control flow under stated assumptions. If a bound is hit, that edge traps instead of computing a wrong result, and every function is replay-checked against the protected code.

# Sample 1: VMProtect 3.12 (`quick_sort`)

**Before** (`sample-c/sample`, unprotected, 152 bytes, Hex-Rays):

```c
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

```c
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

```c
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

```c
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

  **Update (December 30, 2026):** This has been reported to Oreans, and they're looking into it.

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
