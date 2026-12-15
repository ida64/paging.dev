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

## 1. Specialization (Partial Evaluation)

Specialization partially evaluates the machine code directly from the function entry. Applied to an interpreter and its bytecode, this is the first Futamura projection (see [References](#references)):

* **State.** Every register, flag, and stack byte is either a concrete constant or a bit-vector expression over run-time unknowns (arguments, loaded memory, call results). Read-only image bytes are constants, so a VM's bytecode stream and handler tables are known data.
* **Execution.** Instructions execute forward from entry. Operations over constants fold away, eliminating the interpreter's fetch, decode, and dispatch loop. Operations that depend on run-time inputs are emitted as residual code (loads, stores, calls, arithmetic).
* **Contexts.** A context is a program point paired with the constant state actually read there. Reaching the same VM handler with a different virtual program counter creates a distinct context, which unrolls the interpreter over its bytecode.
* **Termination.** Edges arriving with different values in unread slots are joined. Slots that take too many distinct values (such as loop counters) are widened to run-time values so the protected program's own loops close and reach a fixpoint.

## 2. Semantic Cuts

When a jump target evaluates to a symbolic expression rather than a constant:

* **Constancy check.** The target expression is sampled across inputs. If every sample agrees, Z3 is queried to prove it constant, collapsing opaque predicates and canceling arithmetic.
* **Cut selection.** Otherwise, `scs` searches the expression DAG for a minimal set of sub-expressions (small total bit-width) that fully determines the target. A VM encodes "branch if less than" as arithmetic selecting the next bytecode address; the cut recovers that 1-bit condition.
* **Case split.** Each feasible value of the cut yields a concrete jump target. Residual code branches on the cut value, and along each branch edge everything determined by the cut is substituted with its constant. The original program's control flow reappears as native branches.
* **Soundness.** Every case split emits a trapping default, and any constant Z3 cannot prove is guarded by a run-time check.

## 3. Recursion and Observational Quotienting

Self-recursion is recognized when the abstract state at a point matches the entry state shifted by a stack frame. The quotient stage then treats the residual program as a system observable only through external calls, non-private memory, and the return value. It drops dead VM/interpreter state, merges observationally equivalent blocks (by Moore partition refinement), and promotes private stack slots into local variables.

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
* **Bisection-based cut refinement:** A. Zeller and R. Hildebrandt, [*Simplifying and Isolating Failure-Inducing Input*](https://doi.org/10.1109/32.988498) (delta debugging, IEEE TSE 2002).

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
