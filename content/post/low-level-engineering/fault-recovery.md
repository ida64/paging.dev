---
title: "Recovering from kernel oopses with hypervisor rollback"
description: "Running a Linux driver call as a transaction on Hypervisor.framework: if the kernel oopses partway through, the hypervisor rewinds the machine and the caller gets -EIO."
date: 2026-12-23
tags: [hypervisor, linux, arm64]
categories: [Low Level Engineering]
draft: false
---

When a driver oopses halfway through a call, Linux kills the task and keeps going, but the driver's mess stays: locks held, lists half linked, memory leaked. I wanted to see if a hypervisor could undo all of it, so that a crashed call just returns `-EIO`.

It can, but restoring RAM is only part of the job. The code is at [ida64/fault-recovery](https://github.com/ida64/fault-recovery): a small VMM on Apple's Hypervisor.framework running Linux 6.18, with a deliberately buggy driver.

# How it works

The driver wraps its handler in two hypercalls:

```asm
hvc  #HVC_ENTER     // snapshot, write-protect RAM
blr  x9             // the driver's handler
hvc  #HVC_COMMIT    // it returned, so keep the changes
```

```d2 {alt="Flow of one transaction: enter, run the handler, then commit or roll back"}
direction: right
enter: "enter: snapshot,\nwrite-protect RAM" {class: start}
run: handler runs
log: log old page
commit: "commit: drop log,\nsend I/O" {class: good}
rollback: "roll back: restore,\ndiscard I/O" {class: bad}
ok: "handler's result" {class: end}
tramp: "trampoline:\nflush TLB"
eio: "-EIO" {class: end}

enter -> run
run -> log: "first write\nto a page"
log -> run
run -> commit: returns
run -> rollback: oopses
commit -> ok
rollback -> tramp -> eio
```

- **Enter** saves the CPU state and makes guest RAM read-only at stage 2.
- **The first write to each page** faults to the VMM, which copies the old page to an undo log and allows the write.
- **Commit** drops the log.
- **An oops** reaches a die notifier in the guest, which makes a third hypercall. The VMM copies the old pages back, restores the registers, and resumes in a small trampoline with `x0 = -EIO`.

The trampoline exists because memory went back in time and the TLB didn't. It flushes the TLB and instruction cache with interrupts masked, then returns to the caller through the original stack frame.

# What RAM alone misses

The first version restored RAM and the crashed core. That worked on one core with no I/O, and mostly fell apart beyond that.

- **The other core** kept its registers while its memory was rewound, so it lost updates, or panicked or hung if it was doing I/O. A rollback now rewinds every core.
- **The interrupt controller** has to go back too. With only the cores rewound, 23 of 240 trials hung, because interrupts acknowledged during the call were forgotten.
- **Disk writes and packets** had already left the VM. The VMM now holds them until commit and discards them on rollback.

# Results

Each trial boots a fresh VM and single-steps one driver call to a random instruction, where the VMM injects an undefined-instruction exception. It then checks the driver's state, the kernel log, a background load on the second core, the disk and the network.

Trials recovered out of 30, with the same seeds in every column. *Rewind* covers all cores and the interrupt controller; *hold* keeps I/O until commit.

| Setup | Neither | Rewind | Hold | Both |
| --- | ---: | ---: | ---: | ---: |
| One core | 30 | 30 | 30 | 30 |
| One core, interrupts | 30 | 30 | 30 | 30 |
| One core, disk | 25 | 25 | 30 | 30 |
| One core, network | 9 | 9 | 30 | 30 |
| Two cores | 0 | 30 | 0 | 30 |
| Two cores, interrupts | 0 | 30 | 0 | 30 |
| Two cores, disk | 1 | 25 | 2 | 30 |
| Two cores, network | 0 | 11 | 0 | 30 |
| Two cores, all three | 0 | 17 | 1 | 30 |

With both fixes, another 1,710 trials on new seeds also recovered. Snapshot, commit and rollback each take about 60 to 170 µs, for calls that dirty 14 to 54 pages.

# Limits

- The handler can't sleep or wait for its own I/O, since nothing is sent until commit.
- Only an oops triggers a rollback. A direct `panic()` or a hang doesn't.
- One transaction runs at a time, and a rollback also undoes whatever the other core did meanwhile.
- Holding I/O only works for emulated devices. Passthrough hardware would bypass it.
- This was tested on five small driver operations and at most two cores.

The ideas aren't new. [Fine-Grained Fault Tolerance](https://pages.cs.wisc.edu/~swift/papers/asplos13_fgft.pdf) also runs driver calls as transactions, without a hypervisor, and [Remus](https://www.usenix.org/legacy/event/nsdi08/tech/full_papers/cully/cully_html/index.html) holds a VM's network output until its checkpoint is safe. The [README](https://github.com/ida64/fault-recovery#prior-art) has the full list.
