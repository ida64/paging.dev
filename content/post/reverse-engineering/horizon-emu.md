---
title: "Horizon Emu: booting the real Horizon kernel on Apple silicon"
description: "Horizon Emu runs the unmodified Nintendo Switch kernel natively on Apple silicon through Hypervisor.framework, with the BPMP, TSEC, secure monitor, GPU and board devices supplied around it."
date: 2026-12-07
tags: [nintendo-switch, emulation, reverse-engineering]
categories: [Reverse Engineering]
draft: false
---

# Summary

- **Real kernel, native CPU.** The retail Horizon kernel (firmware 23.5.0) runs unmodified at EL1 on an M-series core through Hypervisor.framework. Its processes run at EL0.
- **Real boot chain.** The BPMP is interpreted, so package1ldr and the NX bootloader run their own code. The boot ROM runs from a dump or is HLE'd.
- **No silent fakes.** Unwritten registers refuse reads, unmodeled methods return `Unmodeled`, and UNPREDICTABLE encodings stop the core.
- **GPU on Metal.** GM20B / Maxwell B, with pixel programs translated to MSL and a software interpreter as the reference.
- **Ampere, partly.** Shader model 8.6 decodes and disassembles. Nothing executes yet.

The source is at [ida64/horizon-emu](https://github.com/ida64/horizon-emu).

# At a glance

<figure>
<svg viewBox='0 0 760 512' xmlns='http://www.w3.org/2000/svg' role='img' aria-label='Horizon Emu architecture: the kernel runs natively; Horizon Emu supplies everything else' style='width:100%;height:auto;font-family:inherit'><defs><marker id='he-arrow' viewBox='0 0 10 10' refX='9' refY='5' markerWidth='6' markerHeight='6' orient='auto-start-reverse'><path d='M0 0L10 5L0 10z' fill='currentColor' fill-opacity='0.55'/></marker></defs><text x='16' y='34' font-size='15' font-weight='600' fill='currentColor'>The kernel runs natively; Horizon Emu supplies everything else</text><rect x='16' y='56' width='728' height='408' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='32' y='80' font-size='13' font-weight='600' fill='currentColor'>macOS host (Apple silicon)</text><rect x='32' y='96' width='208' height='208' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='136' y='120' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Hypervisor.framework</text><rect x='48' y='136' width='176' height='56' rx='8' fill='#4f8fe8' fill-opacity='0.14' stroke='#4f8fe8' stroke-width='2'/><text x='136' y='160' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Horizon kernel</text><text x='136' y='176' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>EL1, unmodified</text><rect x='48' y='208' width='176' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='136' y='232' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Initial processes</text><text x='136' y='248' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>EL0</text><text x='136' y='288' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>4 vCPUs, 1 host thread each</text><rect x='280' y='96' width='448' height='352' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='504' y='120' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Horizon Emu (Rust)</text><rect x='296' y='136' width='132' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='362' y='160' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Secure monitor</text><text x='362' y='176' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>HLE, EL3 duties</text><rect x='438' y='136' width='132' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='504' y='160' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Guest clock</text><text x='504' y='176' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>traps CNTPCT</text><rect x='580' y='136' width='132' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='646' y='160' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Debugger</text><text x='646' y='176' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>hidden from guest</text><rect x='296' y='216' width='416' height='40' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='504' y='240' font-size='13' text-anchor='middle' fill='currentColor'>MMIO bus: GIC-400, timers, SoC registers</text><rect x='296' y='280' width='98' height='72' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='345' y='304' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>GPU</text><text x='345' y='320' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>GM20B</text><text x='345' y='336' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>to Metal</text><rect x='402' y='280' width='98' height='72' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='451' y='304' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>WiFi</text><text x='451' y='320' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>BCM4356</text><text x='451' y='336' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>to host NAT</text><rect x='508' y='280' width='98' height='72' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='557' y='304' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>ADSP</text><text x='557' y='320' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>Opus</text><text x='557' y='336' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>to libopus</text><rect x='614' y='280' width='98' height='72' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='663' y='304' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>NVDEC</text><text x='663' y='320' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>H.264 to</text><text x='663' y='336' font-size='11' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>VideoToolbox</text><rect x='296' y='376' width='124' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='358' y='400' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>BPMP</text><text x='358' y='416' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>ARM7TDMI interp</text><rect x='442' y='376' width='124' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25'/><text x='504' y='400' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>TSEC</text><text x='504' y='416' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>Falcon v5 interp</text><rect x='588' y='376' width='124' height='56' rx='8' fill='none' stroke='currentColor' stroke-opacity='0.45' stroke-width='1.25' stroke-dasharray='4 4'/><text x='650' y='400' font-size='13' font-weight='600' text-anchor='middle' fill='currentColor'>Ampere*</text><text x='650' y='416' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>decode only</text><g fill='none' stroke='currentColor' stroke-opacity='0.55' stroke-width='1.25'><path d='M224 164H296' marker-end='url(#he-arrow)'/><path d='M240 236H296' marker-end='url(#he-arrow)'/><path d='M345 256V280' marker-end='url(#he-arrow)'/><path d='M451 256V280' marker-end='url(#he-arrow)'/><path d='M557 256V280' marker-end='url(#he-arrow)'/><path d='M663 256V280' marker-end='url(#he-arrow)'/><path d='M420 404H442' marker-end='url(#he-arrow)'/><path d='M296 404H136V304' marker-end='url(#he-arrow)'/></g><text x='260' y='156' font-size='11.5' font-weight='600' text-anchor='middle' fill='currentColor'>SMC</text><text x='260' y='228' font-size='11.5' font-weight='600' text-anchor='middle' fill='currentColor'>MMIO</text><text x='431' y='370' font-size='11.5' text-anchor='middle' fill='currentColor' fill-opacity='0.7'>loads</text><text x='144' y='360' font-size='11.5' fill='currentColor' fill-opacity='0.7'>boots</text><text x='16' y='492' font-size='11.5' fill='currentColor' fill-opacity='0.7'>*: decodes and disassembles shader model 8.6; nothing executes yet</text></svg>
</figure>

The kernel and its processes run natively. SMCs and MMIO exit to host-side models, and the boot chain runs on interpreted cores.

# Scope and method

Most Switch emulators reimplement the OS so games run. This one runs the firmware itself, to study how the kernel boots, what the monitor gives it, what `nim` sends to the CDN, and what ES checks before releasing a title key.

- Every fact in the code cites a public source or a firmware address.
- Claims past a source are marked `[inference]` or `[assumption]`, with the reasoning.
- The repo contains no NVIDIA or Nintendo code, firmware or keys. Users supply their own.
- Size: about 158k lines of Rust, 215 public commits since November 14.

# CPU

## Exits and MMIO

Each core is a vCPU on its own host thread. Anything that reaches EL2/EL3 or unmapped memory exits to the host:

```rust
pub enum Exit {
    Canceled,
    Exception { syndrome: u64, virtual_address: u64, physical_address: u64 },
    VtimerActivated,
    Unknown(u32),
}
```

- MMIO is a stage-2 data abort, completed from the ISS or by decoding the faulting instruction.
- Non-secure access to a secure-only APB block becomes an external abort, as on hardware.

## Entry contract

The kernel parks any core not at EL1 (`0x800d700c`). Secondary cores spin until their implementation-defined registers match core 0's (`0x800d7184`).

```rust
pub const DRAM_BASE: u64    = 0x8000_0000;
pub const ENTRY_PSTATE: u64 = 0x3C5;        // EL1h, DAIF masked
pub const MIDR_EL1: u64     = 0x411F_D073;  // Cortex-A57 r1p3
pub const CPUECTLR_EL1: u64 = 1 << 6;       // SMPEN
```

## Time

The kernel assumes a 19.2 MHz counter. Apple silicon counts at 24 MHz, and the framework can't scale or offset it (no FEAT_ECV). So every `CNTPCT_EL0` read traps:

```rust
match register {
    SysReg::CNTPCT_EL0    => Some(TimerRegister::Count),
    SysReg::CNTP_CTL_EL0  => Some(TimerRegister::Control),
    SysReg::CNTP_CVAL_EL0 => Some(TimerRegister::CompareValue),
    _ => None,
}
```

Guest time is one lock-free atomic word, and it stops while the machine is paused.

## Invisible debugging

- Breakpoints and steps use the real `DBGBVRn_EL1` pairs and `MDSCR_EL1.SS`, trapped to the host.
- Guest debug-register accesses are served from a shadow, so the guest sees only its own values.
- An armed `BRK` is reflected into the guest's EL1 vector with native-looking `ESR`/`ELR`/`SPSR`/`FAR`.
- Guest memory is never patched.

# Boot chain

1. **Boot ROM.** From a dump, it runs on the BPMP through an emulated IPATCH (up to 12 fuse-driven overrides, `0x100590`). Without a dump, `bootrom.rs` reconstructs the post-ROM state.
2. **BPMP.** The ARMv4T interpreter runs package1ldr and the NX bootloader. An `Assist` adds an IRAM instruction cache and a trace ring.
3. **TSEC.** The Falcon v5 interpreter runs the code package1ldr loads.
4. **Secure monitor.** Host-side cold boot: IRAM mailbox, then package2 checks (RSASSA-PSS, AES-128-CTR, per-payload SHA-256), then the drop to EL1.
5. **Kernel.** It calls the monitor with `SMC #1` and forwards privileged `SMC #0` calls. SC7 sleep and resume are modeled at both ends.

One inference worth noting: no public source says how many registers `mpush $rN` saves. Nintendo's TSEC boot code settles it. A `0x94` frame, a `0x84` buffer at `$sp + 0x14` and `mpopaddret $r0, 0x94` only fit if exactly one register is pushed.

# GPU

- **Front end:** BAR0, BAR1 through page tables and the SMMU, host FIFO, PMU and FECS. The driver checks BAR1 on every power-on.
- **Classes:** `0x902D`, `0xA0B5`, `0xB0B5`, `0xB197`, `0xB1C0`, `0xA140`, executed synchronously.
- **Shaders:** the decoder was checked against all 102 NVN programs in the starter applet. Pixel programs become MSL with `math_mode(safe)` and `fp contract(off)`, matching the interpreter bit for bit.
- **Fallback:** a draw Metal can't express runs in software, counted by reason.

Render targets live on the host GPU, so stage-2 permissions keep guest memory coherent:

| Mechanism | Removes | On fault |
| --- | --- | --- |
| Write watch | Write permission | Marks the page written, restores permission |
| Read guard | All permissions | Writes the render target back first |

# Board devices

| Device | Firmware executed? | What's modeled |
| --- | --- | --- |
| BCM4356 WiFi | No | `pciedev_shared_t` and message rings; slirp-style NAT; `--air` for local wireless |
| ADSP | No | Mailbox protocol; wave buffer voices; Opus via libopus |
| NVDEC | No | Boot gated on firmware hash; H.264 via VideoToolbox |
| Joy-Con | No | Wired UART handshake at 1 Mbaud |

# Tooling

| Tool | Purpose |
| --- | --- |
| Snapshots | Full machine state, saved in guest time |
| Control socket | JSON scripting: input, screenshots, status, `save_state` |
| `--trace-svc`, `--trace-ipc` | Decoded SVCs and CMIF/TIPC, with service names |
| `--list-threads` | Guest threads from kernel objects and frame records |
| `download-firmware` | Fetches updates as `nim` does, with the console's own TLS client cert |

# Conclusion

This was fun, mostly because each layer explained the one above it.

What's still not finished:

- **Group 0 / FIQ:** interrupts 28, 77 and 90 stay undriven.
- **TSEC secure and context DMA:** refused, not modeled.
- **`mpush` order:** inferred, not proven.
- **Counter trap:** a fixed cost with no way around it.
- **Ampere:** no device model, classes or interpreter.
