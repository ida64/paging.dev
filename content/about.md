---
title: About
description: Paige writes about reverse engineering, emulators, hypervisors and ARM64 internals.
---

I'm Paige. I take software apart to see how it works, then usually write something that runs it, breaks it or puts it back together.\
Most of that happens at the bottom of the stack: boot chains, kernels, hypervisors and obfuscated ARM64.

# Things I've worked on

- **[Horizon Emu](/post/reverse-engineering/horizon-emu/)** boots the unmodified Nintendo Switch kernel on Apple silicon.
- **[scs](/post/reverse-engineering/scs/)** turns code protected by VMProtect and Code Virtualizer back into C you can recompile, with no rules specific to either one.
- **[Fault recovery](/post/low-level-engineering/fault-recovery/)** rolls a Linux VM back when a driver oopses, so the caller just gets `-EIO`.
- **[SX OS](/post/reverse-engineering/sxos/)** is a teardown of a Switch piracy firmware that hides its real loader inside a Game Boy emulator.
- **[ios-wasm](https://github.com/ida64/ios-wasm)** is an iPhone 5 emulator that runs in the browser.

# About this site

These are the long versions: what I found, how I checked it, and what I couldn't work out. Samples are included when I can share them.

The rest of my code is on [GitHub](https://github.com/ida64). New posts go out over [RSS](/rss.xml).
