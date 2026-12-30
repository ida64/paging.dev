---
title: SX OS
description: "Tearing down SX OS's boot.dat v2.0.1: a Game Boy emulator that launches the real loader, a Supervision game left running on the BPMP, timing traps, a decoy chain with an eMMC brick, and how it patches Horizon to emulate game cards."
date: 2026-11-29
tags: [nintendo-switch, reverse-engineering]
categories: [Reverse Engineering]
draft: false
---

# Summary

I've been working with the Nintendo Switch recently, so I wanted to look at Team Xecuter's SX OS, a paid custom firmware built mainly for piracy. This post takes apart `boot.dat` V2.0.1, from the first BPMP stage to the code that runs inside Horizon. To keep the length down, it leaves out ROMMENU and the parts that are close copies of Atmosphère (sm and fs_mitm).

The main findings:

- **The real loader is launched from inside a Game Boy emulator.** payload80 runs a 32 KiB Game Boy ROM, and three hooks in the emulator do the actual work: they write a marker to `TPIDR_EL3`, swap a decoy boot descriptor for the real one, and start the next stage only if a PMU cycle count falls inside a fixed window. A second emulator, a Watara Supervision running a commercial game, is left running on the BPMP.
- **A static dump leads to a decoy.** Without the descriptor swap, the bootloader loads a parallel chain that ends in a hello-world KIP. The decoy is also the only place with a working brick routine. The copies on the real path are stubs.
- **The brick routine scrambles the BOOT0 BCTs and password-locks the eMMC.** The scramble is an XOR with a fixed LFSR stream and the password is fixed, so both steps should be reversible with external eMMC access.
- **Every native layer is protected the same way.** Functions are decrypted one at a time through the Security Engine, with part of the AES counter computed on the TSEC Falcon by a small VM that runs permuted SH-4 code. Some call sites derive their constants from a hash of their own image, so a patched image produces garbage code about once every 64 passes. The loader logic itself runs in MIPS guests with permuted opcodes.
- **The license is an RSA-2048 signature over the eMMC CID.** payload80 verifies it and zeroes an invalid one before handing it on. Most later stages only test whether the license is blank.
- **Game-card emulation doesn't break any cryptography.** FS's random generator is patched to fill its buffer with `0x11`, which makes the host's half of the session key predictable.
- **The kernel patches are Atmosphère's.** The kernel table and all 14 patches are byte-for-byte the ones in fusée.

# Background

SX OS came out in 2018. It booted through the Tegra X1 bootrom bug ([CVE-2018-6242](https://nvd.nist.gov/vuln/detail/CVE-2018-6242), "Fusée Gelée"), which Nintendo couldn't patch on early consoles. It shipped with the SX Pro injector dongle and needed a paid license. When Nintendo fixed the bug in newer hardware, Xecuter released modchips for the patched consoles.

The project ended in 2020, when the [US Department of Justice indicted](https://www.justice.gov/usao-wdwa/pr/two-members-notorious-videogame-piracy-group-team-xecuter-custody) three of its members: Max Louarn (48, French), Yuanning Chen (35, Chinese) and Gary Bowser (51, Canadian; yes, really). Only Louarn and Bowser were arrested. Chen is presumably still free because China doesn't extradite to the US.

Parts of SX OS have been examined in public before. In June 2018, shortly after release, Mike Heskin (hexkyz) [reported](https://wololo.net/2018/06/25/nintendo-switch-team-xecuters-sx-os-has-functionality-to-brick-your-console/) that it contained code meant to brick the console of anyone tampering with it. He and naehrwert also published an [unpacker](https://gist.github.com/hexkyz/cef102e45cea2cfba1350c7c42199983) for `boot.dat`, and this post uses its file names. As far as I know, there is no public write-up of the whole chain. This post follows V2.0.1 from stage2 to the Loader KIP: the emulators, the decoy chain, the obfuscation layers and the Horizon patches.

## Method

Static analysis was done in IDA with Hex-Rays. The self-decrypting chunks were decrypted statically, and the AArch64 layers were run under Unicorn with models of the Security Engine, the TSEC mailbox, `TIMERUS`, the PMU cycle counter and the SD and eMMC controllers.

Where this post says something was seen in emulation, these limits apply:

- Run lengths are counted in executed basic blocks.
- `TIMERUS` and the PMU cycle counter are derived from the block count (0.02 µs and 12 cycles per block by default), so whether a timing check passes depends on those two rates. I didn't measure either window on hardware.
- The TSEC is not emulated. Its mailbox is answered with `T` computed directly.
- The harness only runs the AArch64 layers. The ARM32 layers (payload98 and its decoy) were read statically.
- The CPU model runs below EL3 with the MMU off, and system-register accesses that fault are latched and skipped.
- Every SD and eMMC command succeeds immediately. eMMC reads return zeros, and writes are captured.

## The Boot Chain

```d2 {alt="SX OS boot chain: the real path from stage2 to the payloads, and the decoy path"}
s2: "stage2\nBPMP, 0x40020000" {class: start}
p80: "payload80\nEL3, 0x80000000\nGame Boy emulator + MIPS guest"
bl: "bootloader menu\n0x88000000"
p90: "payload90\n0xC39E40"
p98: "payload98\nBPMP, 0xD2F960\nSupervision emulator"
a0: "payloadA0\npatchers + Loader,\nsm, fs_mitm KIPs" {class: end}
d90: "decoy layer\n0xA81750" {class: decoy}
d98: "decoy BPMP layer\n0xB774C0" {class: decoy}
dt: "decoy table\nhello-world KIP" {class: decoy}
brick: "BOOT0 scramble\n+ eMMC lock" {class: bad}

s2 -> p80
p80 -> bl: "descriptor slot 0x80168830"
bl -> p90: "slot holds\nreal descriptor"
p90 -> p98
p90 -> a0
bl -> d90: "only if slot still holds\nstatic descriptor" {style.stroke-dash: 4}
d90 -> d98: {style.stroke-dash: 4}
d90 -> dt: {style.stroke-dash: 4}
d90 -> brick: "TPIDR_EL3\nmarker absent" {style.stroke-dash: 4}
```

## Stage 2

### Init

Brings up the eMMC and reads the console's BCT from BOOT0, then the SD card and its filesystem (FAT or exFAT), the PMIC and charger, and DRAM last.

The entry stub at `0x40025D54` only sets SYS mode, `sp = 0x40008000` and clears `.bss` (`0x4002A350..0x4002A9BC`). Everything else happens in `main`, in this order:

```c
// 0x40020DFC
void main(void) {
    if (emmc_init_select_boot0() != 0) // 0x4002403C, SDMMC4 (0x700B0600)
        for (;;);
    emmc_read((void *)0x40000100, 0, 20);  // BOOT0 sectors 0-19: the console's BCT (0x2800 bytes)
    if (sd_init() != 0)                // 0x400227E8, SDMMC1 (0x700B0000), 4-bit
        for (;;);
    if (fs_mount() != 0)               // 0x400217CC: MBR, then FAT12/16/32 or exFAT
        for (;;);

    pinmux_init();                     // 0x40023F68: SDMMC1 pads, PZ1 card detect, I2C pads, PE4 high
    i2c_init(I2C5);                    // 0x7000D000: PMIC bus
    i2c_init(I2C1);                    // 0x7000C000
    FUSE_DISABLEREGPROGRAM = 1;        // 0x7000F82C
    pmic_write(0x00, 0x92);            // MAX77620 (I2C5 0x3C) CNFGGLBL1
    if (pmic_read(0x05) == 0x08)       // IRQTOP: only the RTC bit set
        pmic_write(0x41, pmic_read(0x41) ^ 2);  // ONOFF_CNFG1.PWR_OFF: power off
    charger_init();                    // 0x40022BB0: I2C1 0x6B regs 0-9 = 02 20 60 00 B2 B2 03 4B C0 00,
                                       //             then 06 E0 00 to I2C1 0x18
    sdram_init();                      // 0x400241D0
    // ... key derivation (0x40021248)
}

// 0x4002403C
int emmc_init_select_boot0(void) {
    sdmmc_setup(&sdmmc4);              // CLK_SOURCE_SDMMC4 = 0xE, reset, 1-bit
    emmc_cmd(0, 0);
    for (int n = 0x4E21; emmc_cmd(1, 0x40FF8080), !(resp[0] & 0x80000000); )  // OCR busy bit
        if (--n == 0) return -2;
    emmc_cmd(2, 0);                    // CID -> 0x4002A9AC
    emmc_cmd(3, 0x10000);  emmc_cmd(9, 0x10000);  emmc_cmd(7, 0x10000);
    emmc_cmd(13, 0x10000); emmc_cmd(16, 0x200);   emmc_cmd(13, 0x10000);
    emmc_cmd(6, 0x03B30100);           // SWITCH EXT_CSD[179] PARTITION_CONFIG = 1: BOOT0
    emmc_cmd(6, 0x03B70200);           // SWITCH EXT_CSD[183] BUS_WIDTH = 2: 8-bit
    sdmmc_set_bus_width(&sdmmc4, 8);
    return 0;                          // each failing command returns -3..-11
}

// 0x400241D0
void sdram_init(void) {
    // BCT sdram_params[] at BCT + 0x58C, 0x768 bytes each
    const u8 *p = (u8 *)0x4000068C + 0x768 * ((FUSE_RESERVED_ODM4 /* 0x7000F9D8 */ >> 3) & 3);
    pmic_write(0x22, 0x05);            // MAX77620 SD_CFG2
    pmic_write(0x17, 0x28);            // SD1 (DRAM rail) = 1.1 V
    // ... EMC/MC programming from p
}
```

DRAM comes up last, and its timings come from the console's own BCT, which is why BOOT0 is read before anything else.

### Key derivation

At `0x40021248`, stage2 runs Nintendo's TSEC firmware from BOOT0, CMAC-checks the keyblob and derives the device key and BIS keys 0-2 (BIS 3 is a copy of BIS 2). The 160-byte result goes to `0x40008110`, and only the NAND dump/emuNAND code (`0x88007128`) uses it.

`read_package1` finds package1 through the BCT that `main` read and copies it to DRAM at `0xC0000000`. The TSEC firmware is the first 0x100-aligned block in it that starts with `0xCF42004D`:

```c
// 0x40021118
u32 read_package1(void *dst /* 0xC0000000 */, u32 max /* 0x1000000 */) {
    u8 *bct = (u8 *)0x40000100;
    u32 len = *(u32 *)(bct + 0x233C);          // bootloader[0].length
    u32 blk = *(u32 *)(bct + 0x2334);          // bootloader[0].start_blk
    u32 n   = (len + 0x1FF) >> 9;
    if ((max >> 9) < n)
        return 0;
    if (emmc_select_partition(1) != 0          // CMD6 0x03B30100, BOOT0
     || emmc_read(dst, (blk * 32) & 0x7FFFFF, n) != 0)
        return 0;
    return len;
}

// 0x40021368
int tsec_get_key(u8 key[16]) {
    u8 *pk1 = (u8 *)0xC0000000;
    u32 len = read_package1(pk1, 0x1000000);
    if (len == 0)
        return -1;
    for (u8 *p = pk1; p + 0xF00 <= pk1 + len; p += 0x100) {
        if (*(u32 *)p != 0xCF42004D)
            continue;
        clock_enable(TSEC, HOST1X, SOR_SAFE, SOR0, SOR1, KFUSE);
        falcon_setup();                        // 0x40025BE0: IRQMSET/IRQDEST/ITFEN
        tsec_load_imem(p, 0xF00);              // 0x40025C14: DMA through 0x54501110..0x54501118
        tsec_start();                          // 0x40025C84: [0x50003300] = 0x34C2E1DA, MAILBOX0 = 1, CPUCTL = 2
        if (tsec_wait() != 0)                  // 0x40025CC8: MAILBOX1 (0x54501044) == 0xB0B0B0B0 within 2000 us
            return -1;
        // 0x40025D0C: read and zero SOR1 DP_HDCP_BKSV_LSB, TMDS_HDCP_BKSV_LSB, TMDS_HDCP_CN_MSB/LSB
        read_and_clear(key, 0x545801E8, 0x5458021C, 0x54580208, 0x5458020C);
        return 0;
    }
    return -1;
}
```

The rest is Nintendo's standard key derivation, using the sources stored at `0x4002A058..0x4002A128`:

```c
// 0x40021248
int derive_keys(u8 out[160]) {
    u8 kek[16], mac_key[16], mac[16];
    u8 keyblob[0xB0];                                 // mac[16] | ctr[16] | body[0x90]

    if (tsec_get_key(out) != 0)                       // out[0x00]: TSEC key
        return -1;
    if (read_keyblob(keyblob, 0) != 0)                // 0x40021168: BOOT0 sector 0xC00 (0x180000)
        return -1;

    se_set_keyslot(13, out, 16);
    se_aes_ecb_decrypt(13, kek, keyblob_key_source_00, 16);          // 0x4002A088 DF206F59...
    se_aes_ecb_decrypt(14, kek, kek, 16);                            // keyslot 14 = SBK
    se_set_keyslot(15, kek, 16);                                     // keyblob key 0
    se_aes_ecb_decrypt(15, mac_key, keyblob_mac_key_source, 16);     // 0x4002A078 59C7FB6F...
    se_set_keyslot(11, mac_key, 16);
    se_aes_cmac(11, mac, keyblob + 0x10, 0xA0);
    if (memcmp(mac, keyblob, 16) != 0)
        return -2;
    // the keyblob body is never decrypted

    se_aes_ecb_decrypt(15, out + 0x10, per_console_key_source, 16);  // 0x4002A068: device key
    se_set_keyslot(15, out + 0x10, 16);

    bis_key_00 (out + 0x20, bis_key_source_00);                      // 0x4002A0B8, crypt
    bis_key_00 (out + 0x30, bis_key_source_00 + 16);                 //             tweak
    bis_key_kek(out + 0x40, bis_kek_source, bis_key_source_01);      // 0x4002A058, 0x4002A0D8
    bis_key_kek(out + 0x50, bis_kek_source, bis_key_source_01 + 16);
    bis_key_kek(out + 0x60, bis_kek_source, bis_key_source_02);      // 0x4002A0F8
    bis_key_kek(out + 0x70, bis_kek_source, bis_key_source_02 + 16);
    memcpy(out + 0x80, out + 0x60, 32);                              // BIS 3 = BIS 2
    return 0;
}

// 0x400211AC
void bis_key_00(u8 *dst, const u8 *src) {
    u8 k[16];
    se_aes_ecb_decrypt(15, k, retail_specific_aes_key_source, 16);  // 0x4002A118 E2D6B87A...
    se_set_keyslot(9, k, 16);
    se_aes_ecb_decrypt(9, dst, src, 16);
}

// 0x400211E4: generate_kek + generate_key
void bis_key_kek(u8 *dst, const u8 *kek_src, const u8 *src) {
    u8 k[16];
    se_aes_ecb_decrypt(15, k, aes_kek_generation_source, 16);  // 0x4002A098 4D870986...
    se_set_keyslot(9, k, 16);
    se_aes_ecb_decrypt(9, k, kek_src, 16);
    se_set_keyslot(9, k, 16);
    se_aes_ecb_decrypt(9, k, aes_key_generation_source, 16);   // 0x4002A0A8 89615EE0...
    se_set_keyslot(9, k, 16);
    se_aes_ecb_decrypt(9, dst, src, 16);
}
```

`main` stores the result, then reloads the TSEC with the Falcon VM:

```c
// 0x40020E62
if (derive_keys(keys) != 0) {
    *(u32 *)0x40008100 = 0;
    memset((void *)0x40008110, 0, 160);
} else {
    *(u32 *)0x40008100 = 1;
    memcpy((void *)0x40008110, keys, 160);
}
clock_enable(TSEC, HOST1X);                     // 0x40025BA8
falcon_setup();
tsec_load_imem((void *)0x40020100, 0xAAB);      // Falcon VM code
tsec_load_dmem((void *)0x400260D8, 0x310);      // 0x40025C5C: VM bytecode
tsec_start();
```

Keyslots 9, 11, 13 and 15 are not cleared afterwards.

### Update check

If `/sxos.upd` exists, stage2 copies an embedded routine to `0x40010000` and runs it. This is how it applies the `boot.dat` that ROMMENU has already downloaded and hash-checked:

```c
// 0x40020E9A
if (f_open(&fp, L"/sxos.upd", 0) == 0) {
    memcpy((void *)0x40010000, update_blob, 0x3C48);  // 0x400263E8..0x4002A030
    ((void (*)(void))0x40010000)();                   // never returns
}
```

The blob begins with a 64-byte ARM stub that relocates the rest of it to `0x40018000` and runs it there:

```c
// 0x40010000
set_cpsr(SYS_MODE | IRQ_OFF | FIQ_OFF);  // msr cpsr_c, #0xDF
sp = 0x40008000;
memcpy((void *)0x40018000, (void *)0x40010040, 0x3C08);
((void (*)(void))0x40018055)();          // Thumb
```

The relocated code is a standalone loader with its own SD driver, FatFs and SHA/AES code; it uses nothing from stage2:

```c
// 0x40018054
void update_main(void) {
    u8 key[16] = hex("47E6BFB05965ABCD00E2EE4DDF540261");  // stored byte by byte
    u8 ctr[16] = hex("8E4C7889CBAE4A3D64797DDA84BDB086");
    struct {
        char magic[16];                   // "TX BOOT\0V2.0.1\0\0"
        u8   s2_sha256[32];
        u32  s2_load, s2_size, s2_flags;  // +0x30: 0x40020000, 0xA350, 1
        u8   _pad[0xA4];
        u8   hdr_sha256[32];              // +0xE0
    } hdr;
    u8 hash[32];
    u32 n;

    i2c_init();
    pmic_write(0x27, 0xF2);  // MAX77620 LDO2 = 3.3 V (SD card rail)

    if (sd_init() == 0
     && f_mount(&fs, "", 1)          == FR_OK
     && f_stat("/sxos.upd", NULL)    == FR_OK
     && f_unlink("/boot.dat")        == FR_OK
     && f_rename("/sxos.upd", "/boot.dat") == FR_OK
     && f_open(&fp, "/boot.dat", FA_READ) == FR_OK
     && f_read(&fp, &hdr, 0x100, &n) == FR_OK && n == 0x100)
    {
        se_sha256(&hdr, 0xE0, hash);
        if (memcmp(hash, hdr.hdr_sha256, 32) == 0
         && f_read(&fp, (void *)hdr.s2_load, hdr.s2_size, &n) == FR_OK && n == hdr.s2_size)
        {
            if (hdr.s2_flags & 1) {
                se_set_keyslot(12, key, 16);
                se_set_ctr(ctr);
                se_aes_ctr(12, hdr.s2_load, hdr.s2_load, hdr.s2_size);  // in place
            }
            se_sha256((void *)hdr.s2_load, hdr.s2_size, hash);
            if (memcmp(hash, hdr.s2_sha256, 32) == 0) {
                ((void (*)(u32))hdr.s2_load)(0x100);  // boot the new stage2
                return;
            }
        }
    }
    udelay(100000);
    pmic_write(0x41, pmic_read(0x41) ^ 2);  // ONOFF_CNFG1.PWR_OFF: power off
    for (;;);
}
```

The update is committed before anything is checked: the old `boot.dat` is deleted and `sxos.upd` renamed over it, and only then are the new header and stage2 hash-checked. If a check fails, the console powers off with the broken `boot.dat` already in place for the next boot.

Neither hash is signed: both are stored in the file they protect, so they only catch corruption. The AES key and counter are the same ones every `boot.dat` uses for its stage2.

### Loading boot.dat

Reads the arm64 init and the splash from `/boot.dat` straight to their load addresses, decrypts each in place with its own key in Security Engine (SE) keyslot 12 and checks its SHA-256. CPU0 starts as soon as the arm64 init passes, and the splash is on screen (R8G8B8A8) before its own hash is checked. payload80 comes later, at the handoff.

Each region has a descriptor in stage2's data:

```c
struct region_desc {   // 0x4002A260 splash, 0x4002A2B0 payload80, 0x4002A300 arm64 init (0x50 apart)
    u8  sha256[32];    // of the plaintext
    u8  ctr[16];       // +0x20
    u8  key[16];       // +0x30
    u32 offset;        // +0x40, from the start of boot.dat
    u32 size;          // +0x44
    u32 _unused[2];    // +0x48: 0, 0xFFFFFFFF; never read
};

// 0x40020EBA, after the update check
if (f_open(&fp, L"/boot.dat", 0) != 0)                    // 0x400223C4
    for (;;);

struct region_desc *d = (void *)0x4002A300;               // arm64 init: 0x53FFE0, 0x36370
if (f_lseek(&fp, d->offset) != 0)                         // 0x400227C2
    for (;;);
if (f_read(&fp, (void *)0x80FFFE00, d->size) != d->size)  // 0x40022774
    for (;;);
se_set_keyslot(12, d->key, 16);
se_set_ctr(d->ctr);
se_aes_ctr(12, 0x80FFFE00, 0x80FFFE00, d->size);
verify_sha256((void *)0x80FFFE00, d->size, d->sha256);    // 0x40020DD8: for (;;) on mismatch

*(u64 *)0x81FFFFF0 = 0;                                   // CPU0 mailbox, see Handoff
ccplex_boot_cpu0(0x80FFFE00);                             // 0x40020CB4
ccplex_release_reset();                                   // 0x40020DB4

d = (void *)0x4002A260;                                   // splash: 0x17FFE0, 0x3C0000
// ... f_lseek / f_read to 0xF0000000, same checks
se_set_keyslot(12, d->key, 16);
se_set_ctr(d->ctr);
se_aes_ctr(12, 0xF0000000, 0xF0000000, d->size);          // 768 x 1280 x 4 bytes
display_init();                                           // 0x40022C80: panel and DSI bring-up
display_show(0xF0000000);                                 // 0x4002387C
verify_sha256((void *)0xF0000000, d->size, d->sha256);
```

Starting CPU0 uses the usual Tegra CCPLEX boot sequence:

```c
// 0x40020CB4
void ccplex_boot_cpu0(u32 entry) {
    FLOW_CTLR_BPMP_CLUSTER_CONTROL &= ~1;          // 0x60007098
    cpu_rail_enable();                             // 0x40020BD8: MAX77620 GPIO5 = 0x09,
                                                   //   MAX77621 (I2C5 0x1B) regs 2,3,0,1 = 20 8D B7 B7
    if (!(PLLX_BASE & (1 << 30))) {                // 0x600060E0
        PLLX_MISC_3 &= ~8;                         // 0x60006518: IDDQ off
        udelay(2);
        PLLX_MISC   |= 0x40000;                    // 0x600060E4: lock enable
        PLLX_BASE    = 0x40404E02;
    }
    while (!(PLLX_BASE & (1 << 27)));              // lock
    CLK_SOURCE_MSELECT  = (CLK_SOURCE_MSELECT & 0x1FFFFF00) | 6;  // 0x600063B4
    CLK_OUT_ENB_V      |= 8;                       // 0x60006360
    CCLKG_BURST_POLICY  = 0x20008888;              // 0x60006020
    SUPER_CCLKG_DIVIDER = 0x80000000;              // 0x60006024
    CLK_ENB_V_SET       = 1;                       // 0x60006440
    CPU_SOFTRST_CTRL2  &= ~0xFFF;                  // 0x60006388
    pmc_powergate_on(0x0001, 0);                   // PWRGATE_TOGGLE 0x7000E430 / STATUS 0x7000E438
    pmc_powergate_on(0x8000, 15);
    pmc_powergate_on(0x4000, 14);
    FLOW_CTLR_RAM_REPAIR = 1;                      // 0x60007040
    while (!(FLOW_CTLR_RAM_REPAIR & 2));
    EVP_CPU_RESET_VECTOR = 0;                      // 0x6000F100
    SB_AA64_RESET_LOW    = entry | 1;              // 0x6000C230: AArch64
    SB_AA64_RESET_HIGH   = 0;                      // 0x6000C234
}

// 0x40020DB4
void ccplex_release_reset(void) {
    RST_DEVICES_V     &= ~8;                       // 0x60006358: MSELECT
    RST_CPUG_CMPLX_CLR = 0x20000000;               // 0x60006454: NONCPU
    RST_CPUG_CMPLX_CLR = 0x411F000F;               // CPU0-3, CX0, L2, DBG
}
```

`display_show` sets up window A over the framebuffer:

```c
// 0x4002387C
void display_show(u32 fb) {
    // windows C, B, A: DC_CMD_DISPLAY_WINDOW_HEADER (0x54200108) = 0x40/0x20/0x10, DC_WIN_WIN_OPTIONS = 0
    DC_DISP_DISP_WIN_OPTIONS = 0x20000000;   // 0x54201008: DSI_ENABLE
    DC_WIN_COLOR_DEPTH       = 13;           // 0x54201C0C: R8G8B8A8
    DC_WIN_POSITION          = 0;            // 0x54201C10
    DC_WIN_PRESCALED_SIZE    = 0x05000B40;   // 0x54201C18: 1280 lines x 2880 bytes
    DC_WIN_DDA_INC           = 0x10001000;   // 0x54201C24
    DC_WIN_SIZE              = 0x050002D0;   // 0x54201C14: 720 x 1280
    DC_WIN_LINE_STRIDE       = 0x06000C00;   // 0x54201C28: 3072 bytes = 768 pixels
    DC_WINBUF_SURFACE_KIND   = 0;            // 0x5420202C: pitch
    DC_WINBUF_START_ADDR     = fb;           // 0x54202000
    DC_WIN_WIN_OPTIONS       = 0x40000000;   // WIN_ENABLE
    DC_CMD_DISPLAY_COMMAND   = 0x20;         // 0x542000C8: C_DISPLAY
    DC_CMD_STATE_CONTROL     = 0x300;        // 0x54200104: update
    DC_CMD_STATE_CONTROL     = 3;            //             activate
    gpio_write(168, 1);                      // PV0: backlight
}
```

### Splash marker

Writes `0xAB` to the alpha bytes of the first four splash pixels (`0xF0000003/7/B/F`).

```c
// 0x40020F92, right after the splash hash check
*(u8 *)0xF0000003 = 0xAB;  // alpha of pixel 0
*(u8 *)0xF0000007 = 0xAB;  // pixel 1
*(u8 *)0xF000000B = 0xAB;  // pixel 2
*(u8 *)0xF000000F = 0xAB;  // pixel 3
```

`verify_sha256` hangs on a mismatch, so the marker is only written once the splash has decrypted and passed its hash check. The payload80 guest checks only `0xF0000003/7/B`.

### Button check

Sets up GPIO 190/191 as inputs but reads only 190 (PX6, Volume Up) into `0x40008020`. Holding it forces the bootloader's menu.

```c
// 0x40020FA2, GPIO port X registers
gpio_config(190);                 // 0x40023F44: GPIO_CNF  (0x6000D50C) |= 1 << 6
gpio_config(191);                 //                                    |= 1 << 7
gpio_input(190);                  // 0x40023EC0: GPIO_OE   (0x6000D51C) &= ~(1 << 6)
gpio_input(191);                  //                                    &= ~(1 << 7)
*(u8 *)0x40008020 = gpio_read(190) == 0;   // 0x40023EE4: GPIO_IN (0x6000D53C) bit 6, active low
```

The bootloader reads the flag:

```c
// bootloader 0x88007650
bool vol_up_held(void) {
    return *(u8 *)0x40008020 || gpio_read(190) == 0;   // latched by stage2, or still held
}

// bootloader 0x8800596C
if ((read_tpidr_el2() | vol_up_held()) == 0)   // license status 0, Volume Up not held
    boot(desc, 0);                             // 0x88007504
// otherwise: the menu
```

### Handoff

Loads payload80, then loads a key built from byte immediates into keyslot 12, writes `0x80000000` to CPU0's mailbox and parks the BPMP. CPU0 has been running the arm64 init since the loading step.

payload80 is loaded only now, after the marker and the button check:

```c
// 0x40020FCC
struct region_desc *d = (void *)0x4002A2B0;        // payload80: 0xA450, 0x175B90
if (f_lseek(&fp, d->offset) != 0)
    for (;;);
if (f_read(&fp, (void *)0x80000000, d->size) != d->size)
    for (;;);
se_set_keyslot(12, d->key, 16);                    // C9B2B700...1B28
se_set_ctr(d->ctr);
se_aes_ctr(12, 0x80000000, 0x80000000, d->size);
verify_sha256((void *)0x80000000, d->size, d->sha256);

u8 key[32] = {0};
key[0] = 0xC4; key[1] = 0x6F; /* ... */ key[15] = 0xA0;  // each byte from a register add/sub of the last
se_set_keyslot(12, key, 16);                       // C46F64F4BEC6FC861BCF2ADFFBE76FA0

*(u64 *)0x81FFFFF0 = 0x80000000;                   // CPU0 mailbox
park(8);                                           // 0x4002001C (ARM)

// 0x4002001C
void park(u32 r0) {
    u32 r4 = r0;
    while (r4 != 0);           // 0x40020024: cmp r4, #0 / 0x40020028: bne 0x40020024
}
```

Meanwhile the arm64 init (EL3 on CPU0) has been waiting on that mailbox:

```c
// 0x81035F90
// (entry 0x80FFFE00: one RMR_EL3 warm reset, then 0x81036024: spin unless MPIDR.Aff0 == 0)
void arm64_init_main(void) {
    mmu_enable_el3();             // 0x81035EC0: 1 GiB identity blocks, 0x40000000 device,
                                  //   0x80000000-0x17FFFFFFF normal; SCTLR_EL3 = 0x30C51835
    for (;;) {
        void (*entry)(void);
        do {
            dcache_flush(0x81FFFFF0, 4);           // dc civac
            entry = *(void **)0x81FFFFF0;
        } while (entry == NULL);
        dcache_flush(0x80000000, 0x2FC000);
        dcache_flush(0x80300000, 0x2FC000);        // the X + 0x300000 chunk-decryption area
        icache_inval(0x80000000, 0x2FC000);
        icache_inval(0x80300000, 0x2FC000);
        entry();                                   // payload80
    }
}
```

The BPMP never comes back from `park`: it spins at `0x40020024`. payload90's guest later patches `0x40020028` to `ldr pc, [pc, #-4]` with `0x98000000` in the next word, which sends the BPMP to payload98.

## payload80

An obfuscated native Game Boy emulator that launches a MIPS guest from inside the game it runs.

### Guest

`loader_main` (`0x80000034`) initializes eMMC, reads the CID and selects BOOT0, mounts the SD card and stores the license status in `TPIDR_EL2`. It then loads the bootloader to `0x88000000`, decrypts it with AES-CTR in keyslot 12, checks its SHA-256 and jumps to it with `x0 = 0x80168830`. If none of the splash marker bytes at `0xF0000003/7/B` holds `0xAB`, it calls a brick routine (`0x80000560`, stubbed to `return 0`) and hangs instead.

A boot descriptor is 0x4C bytes: `{ u8 sha256[32]; u8 ctr[16]; u8 key[16]; u32 offset, size; u32 pad; }`, with `offset` counted from the start of `boot.dat`. The guest gets two: `a0` is the bootloader's (`0x80168FE8`), and `a1` is the slot at `0x80168830`, which it passes on to the bootloader untouched:

```c
// 0x80000034
void loader_main(struct desc *bl, struct desc *next) {
    init_strings();                     // builds L"boot.dat", L"license.dat" and "WANNA PLAY? :)" at 0x81000900

    if (emmc_init_select_boot0() != 0)  // CMD2 stores the CID at 0x81000040
        for (;;);

    if (*(u8 *)0xF0000003 != 0xAB && *(u8 *)0xF0000007 != 0xAB && *(u8 *)0xF000000B != 0xAB) {
        emmc_brick("WANNA PLAY? :)");   // 0x80000560
        for (;;);
    }

    pmic_sd_power_on();
    if (sd_init() != 0 || f_mount() != 0)
        for (;;);

    set_tpidr_el2(check_license());

    if (f_open(&fp, L"boot.dat", 0) != FR_OK || f_lseek(&fp, bl->offset) != FR_OK)
        for (;;);
    if (f_read(&fp, (void *)0x88000000, bl->size) != bl->size)
        for (;;);

    se_set_keyslot(12, bl->key, 16);
    se_set_ctr(bl->ctr);
    se_aes_ctr(12, 0x88000000, 0x88000000, bl->size);
    se_sha256((void *)0x88000000, bl->size, hash);
    if (memcmp(hash, bl->sha256, 32) != 0)
        for (;;);

    host_jump(0x88000000, next);        // bootloader(x0 = 0x80168830)
}
```

The guest can't touch AArch64 state itself. It reaches the host through one `syscall` funct, with the service picked by a magic number in `$v0`. The funct-63 handler (`0x80163770`, inside the interpreter's `step()` at `0x80162820`) implements four services, accepts four more values as no-ops and hangs on anything else:

| `$v0` | Host action | Helper |
|---|---|---|
| `0xB12440C0` | `dc civac` over `[a0, a0 + a1)` | `dcache_flush` |
| `0xCA44E2FD` | `ic ivau` over `[a0, a0 + a1)` | `icache_inval` |
| `0xD067BBBA` | `blr a0` | `host_call` |
| `0x03E2C710` | `x0 = a1; blr a0` (does not return) | `host_jump` |

`TPIDR_EL2` isn't reachable from MIPS, so `set_tpidr_el2` writes three AArch64 instructions plus a literal to the stack and runs them with `host_call`:

```c
// 0x80001B78
void set_tpidr_el2(u32 value) {
    u32 code[4] = {
        0x18000060,  // ldr w0, =value
        0xD51CD040,  // msr tpidr_el2, x0
        0xD65F03C0,  // ret
        value,
    };
    dcache_flush(code, 16);
    icache_inval(code, 16);
    host_call(code);
}
```

The license is an RSA-2048 signature over the eMMC CID, so it's tied to one console:

```c
// 0x80000294
int check_license(void) {
    u8 *lic = (u8 *)0x81000800;
    int status;

    if (f_open(&fp, L"license.dat", 0) != FR_OK || f_read(&fp, lic, 256) != 256)
        status = -1;  // missing
    else
        status = rsa_verify(lic, /* CID */ (u8 *)0x81000040) == 0 ? 0 : -2;  // valid : invalid
    if (status != 0)
        memset(lic, 0, 256);

    memcpy((void *)0x80FFF000, lic, 256);  // handed to later stages
    dcache_flush((void *)0x80FFF000, 256);
    return status;
}

// 0x80000A94
int rsa_verify(const u8 sig[256], const u8 cid[16]) {
    u8 m[256], hash[32];
    memcpy(m, sig, 256);
    se_rsa_set_key(0, modulus /* 0x80003E3C */, 256, exponent /* 0x80003E38: 65537 */, 3);
    se_rsa_exp(0, m, 256);  // m = sig^e mod n
    se_sha256(cid, 16, hash);
    // 00 01 FF..FF 00 || SHA-256(CID), no DigestInfo
    if (m[0] != 0x00 || m[1] != 0x01 || m[0xDF] != 0x00)
        return -1;
    for (int i = 2; i < 0xDF; i++)
        if (m[i] != 0xFF)
            return -1;
    return memcmp(&m[0xE0], hash, 32) ? -1 : 0;
}
```

### Native

The native side is the Game Boy emulator that runs the ROM described in Game Boy ROM. Its three steps are hooked into the emulator and all run before any storage access:

- Writes `0xE31CDFA7` to `TPIDR_EL3` (`0x80438FB0`, the emulated screen's begin-line method).
- Replaces the decoy descriptor at `0x80168830` with the payload90 descriptor by XORing `payload80[0x171A18:+0x4C]` with `0xFE` (`0x8038EC08`, in the interpreter's handler for opcode `0x7C`, `LD A,H`).
- Requires a PMU cycle count of `65 <= n < 0x40000` before launching the guest (`0x80319F10`, the screen's put-pixel method).

A second timing check runs after every emulated instruction: `tick` (`0x8031E8A0`) times a 3000-step loop with `TIMERUS` and resets the Game Boy if it took outside 16–240 µs, so the first screen line, and with it the guest, is never reached.

The three steps are control-flow-flattened: each is a `while` loop over a state variable, with the states stored as constants in `.data`. With the states resolved:

```c
// 0x80438FB0, screen vtbl slot 0: called at the start of every scanline
int set_marker(void) {
    if (!marker_set) {                    // 0x80175B90
        write_tpidr_el3(0xE31CDFA7);
        marker_set = 1;
    }
    return 1;                             // draw_line renders the line only on 1
}

// 0x8038EC08 (the store), in the interpreter 0x80347EB0: opcode 0x7C (LD A,H), first time only
void swap_descriptor(void) {
    u8 *slot = (u8 *)0x80168830;          // statically the decoy 0xA81750 descriptor
    u8 *src  = (u8 *)0x80171A18;
    for (int i = 0; i < 0x4C; i++)
        slot[i] = src[i] ^ 0xFE;          // now: payload90 at 0xC39E40, size 0xF5B20
}

// 0x80347DE0, after a countdown loop
cycles = read_pmccntr_el0();              // 0x80175B94

// 0x80319F10, screen vtbl slot 2 (put pixel), called per pixel from 0x8033E020
int pmu_gate(void) {
    if ((u32)(cycles - 65) < 0x3FFBF)     // 65 <= cycles < 0x40000
        vm_run(&ctx, 0x6AEAEB02 + 0x15151516 /* = guest_entry 0x80000018 */,
               /* a0 */ 0x80168FE8, /* a1 */ 0x80168830);
    return 1;
}
```

So the PMU check guards the guest launch itself. If the cycle count falls outside the window, as it would under a slow emulator or a debugger, `loader_main` never runs and nothing is loaded.

The guest entry and every pointer in the gate are stored offset by a constant (for example `0xF6183915 + 0xFFFFFFFF89FDD173 = 0x80160A88`, the `vm_run` entry), so none of them appear as plain addresses in the binary.

The swap depends on nothing but the ROM: it runs the first time the emulated CPU executes `LD A,H`, so in emulation moving that opcode moves the swap with it.

### Game Boy ROM

The ROM is 32 KiB at `0x80169038`. Nothing triggers it: running it is the native shell's main loop. Its header reads title `hOT GB/iCEbiRD`, CGB flag `0x00` (`0x143`), cartridge type `0x00` (`0x147`, ROM only).

The CPU0 reset path (`0x801609D8`) clears `.bss`, runs static constructors and tail-calls `native_main` (`0x801611FC`), which takes the ROM's address at `0x80161298`:

```c
// 0x801611FC
void native_main(void) {
    struct cart *cart = (void *)0x8017B610;
    struct gb   *gb   = (void *)0x8017B640;   // gb->cart (+0x08) == cart at runtime

    cart->size = 0x8000;
    cart->rom  = (u8 *)0x80169038;            // adrl x0 at 0x80161294..0x80161298
    cart_init(cart);                          // 0x804421E0
    gb->vtbl->slot3(gb);                      // vtbl 0x80150F00
    gb->display = (void *)0x80175BA8;         // +0x381B8
    gb_reset(gb);                             // 0x803BD3E0
    for (;;)
        gb_run(gb, 1000);                     // 0x80347EB0, 0x74620-byte interpreter
}
// every call above goes through the decrypt / run / re-scrub chunk wrapper

// 0x804421E0
void cart_init(struct cart *c) {
    switch (c->rom[0x147]) {                  // cartridge type
    case 0x00: c->read = rom_read;  c->write = rom_write;  break;  // 0x80153B48, 0x8015612C
    case 0x01: c->read = mbc1_read; c->write = mbc1_write; break;  // 0x80151CF8, 0x801542DC
    case 0x02 ... 0x1E: abort();
    default:   for (;;);
    }
    bank0 = c->rom;                           // 0x801B3918
    bank1 = c->rom + 0x4000;                  // 0x801B3920
    nbanks = c->size / 0x4000;                // 0x80171070
}

// 0x803BD3E0
void gb_reset(struct gb *gb) {
    // ... clear timer / interrupt state
    u8 f = gb->cart->read(0x143);             // CGB flag
    gb->cgb = gb->display->cgb = (f == 0x80 || f == 0xC0);
    gb->t_line  = 456;                        // +0x381A8
    gb->t_mode0 = 204;                        // +0x381A4  HBlank
    gb->t_mode3 = 172;                        // +0x381B0  pixel transfer
    gb->t_mode2 = 80;                         // +0x381AC  OAM search
    gb->t_frame = 10224;                      // +0x381B4  used while the LCD is off
}
```

Game Boy memory sits at `gb + 0x38`, so `gb->mem[0xFF40]` is LCDC. After each instruction, `gb_run` calls `tick`, which runs the `TIMERUS` check and steps the PPU:

```c
// 0x8031E8A0
void tick(struct gb *gb, u32 cycles) {
    gb->clk += 20 * cycles;                   // +0x38194; madd w1, w1, #0x14
    u32 us = timerus_delta_fib(3000);         // 0x80164A54: TIMERUS (0x60005010) before/after a 3000-step loop
    if (us - 16 > 0xE0)                       // unsigned: anything outside 16..240 us
        gb_power_on(gb);                      // 0x80333640: gb_reset + AF=0x11B0 BC=0x0013 DE=0x00D8
                                              //             HL=0x014D PC=0x0100 SP=0xFFFE
    if (gb->mem[0xFF40] & 0x80)               // LCD on
        ppu_step(gb);                         // 0x8031A0B0
    else if (gb->clk > gb->t_frame) {
        frame_done(gb);                       // 0x80333480
        gb->clk -= gb->t_frame;
    }
}

// 0x8031A0B0, one mode change per call
switch (gb->mem[0xFF41] & 3) {                // STAT mode
case 2:                                       // OAM search
    if (gb->clk >= gb->t_mode2) { gb->clk -= gb->t_mode2; STAT |= 3; }
    break;
case 3:                                       // pixel transfer done -> HBlank
    if (gb->clk >= gb->t_mode3) {
        gb->clk -= gb->t_mode3;
        STAT &= ~3;                           // + STAT IRQ if STAT.3
        if (gb->cgb) cgb_line(gb);            // 0x80343E00
        gb->display->vtbl->draw_line(gb->display, LY);  // slot 3: 0x8015B90C -> 0x803148C0
    }
    break;
case 0: /* >= 204: LYC check (0x80314190), next line; LY 144 -> VBlank + frame_done */ break;
case 1: /* >= 456: VBlank lines 144..153 */ break;
}

// 0x803148C0
void draw_line(struct display *d, int ly) {
    struct screen *s = d->screen;             // +0x5A18 = 0x80175BA0, vtbl 0x80151350
    if (s == NULL) return;
    if (s->vtbl[0](s) == 1) {                 // 0x80158C04 -> set_marker 0x80438FB0
        render_pixels(d, ly);                 // 0x8033E020: s->vtbl[2] per pixel
                                              //   = 0x80157698 -> pmu_gate 0x80319F10
        finish_line(d, ly);                   // 0x8043A940
    }
    s->vtbl[1](s);                            // 0x80156850
}
```

The ROM runs `NOP; JP 0x0150; JP 0x6480`, then sets up the sound registers (`NR52=0x8F`, `NR51=0xFF`, `NR50=0x77`, `NR30=0x80`) and HRAM pointers at `0xFF80`–`0xFF87`. Its first `LD A,H` (`0x7C`), at `0x649A`, triggers the descriptor swap. The PPU starts in VBlank (`LY=0x90`) and its clock runs at 20× the CPU's, so line 0 finishes pixel transfer during the 26th instruction (`LDH (0x86),A` at `0x64AA`). The first pixel of that line runs the gate, and `vm_run` never returns.

Outside the timing windows the emulator keeps running the ROM. With the `TIMERUS` check failing, it resets the Game Boy on every instruction. With the PMU gate failing, the gate is called about 160 times per line (18,892 calls over 119 lines in one run), and nothing is written to the framebuffer or display registers.

### Bootloader

The bootloader is plain AArch64 at `0x88000000` with a LittlevGL 5.1 UI. It passes the descriptor slot (`x0`) to `0x8800596C` and reads the license status from `TPIDR_EL2`.

If the license is valid (status 0) and Volume Up isn't held, it boots immediately, before any display init. Otherwise it shows a menu with three options: boot custom firmware, boot the original firmware, or open Options. Custom firmware without a valid license goes through a prompt (`0x88005714`) that verifies nothing: its "Continue" button boots anyway. The only thing an unlicensed console loses here is emuNAND.

```c
// 0x8801D570 (0x88000000: b start)
void start(struct desc *slot /* x0 = 0x80168830 */) {
    memset((void *)0x88033000, 0, 0x38C000);   // .bss up to 0x883BF000
    heap_init();                               // 0x88007768: 0x883BF000, 0x8F000000
    bl_main(slot);
}

// 0x8800596C
void bl_main(struct desc *slot) {
    int status = read_tpidr_el2();             // 0x880074FC: 0 valid, -1 missing, -2 invalid
    hw_init();                                 // 0x88007454: GPIO 190/191 as inputs, eMMC, emunand_probe,
                                               //   SD, mount; any failure: 100 ms, power off
    if (!menu_requested() && status == 0)
        boot(slot, 0);                         // auto-boot, before any display init

    // ... display, LittlevGL init, 50 ms UI task
    for (;;) {
        switch (menu_run()) {                  // 0x88003BA8, re-runs emunand_probe
        case 10:                               // "Boot custom FW"
            if (status == 0 || license_prompt(status))
                boot(slot, 0);
            break;
        case 11:                               // "Boot original FW"
            boot(slot, 1);
            break;
        case 12:                               // "Options"
            options();                         // 0x88004038
            break;
        }
    }
}

// 0x88007650
int menu_requested(void) {
    return *(u8 *)0x40008020 != 0              // stage2's button sample
        || !gpio_read(190);                    // 0x880085BC: held now (active low)
}

// 0x88001090
void emunand_probe(void) {
    u8 buf[512];
    emunand_present = 0;                       // 0x88031030
    if (emmc_select_partition(2) != 0          // CMD6 arg 0x03B30200: BOOT1
     || emmc_read(buf, 0x1E00, 1) != 0)
        power_off_hang();
    if (memcmp(buf, "EMUNAND0", 8) == 0)
        emunand_present = 1;                   // adds the "EmuNAND enabled/disabled" toggle
    if (read_tpidr_el2() != 0 || !emunand_present)
        emunand_enabled = 0;                   // 0x88031034, initially 1
}
```

With a missing license, the prompt's first "Continue" also writes `license-request.dat`: the SHA-256 of the CID followed by 32 bytes from `0x40008000`:

```c
// 0x88005714
bool license_prompt(int status) {
    choice = 0;                                // 0x88036C90
    show(status == -1 ? "Hello there! ... we will now generate a file called license-request.dat ..."
                      : "Oh no! The license.dat file on your microSD card is invalid ...",
         /* Continue */ status == -1 ? 1 : 3, /* Back */ 2);
    for (;;) {
        ui_wait(&choice);                      // lv task loop until a button sets choice
        if (choice != 1)
            break;
        int ok = write_license_request() == 0;
        show(ok ? "Success! ..." : "Error! Could not save license-request.dat ...",
             /* Continue */ 3, /* Back */ 2);  // 0x88005524
        choice = 0;
    }
    return choice == 3;
}

// 0x880076EC
int write_license_request(void) {
    u8 req[64];
    se_sha256(cid /* 0x88037014 */, 16, req);
    memcpy(req + 32, (void *)0x40008000, 32);
    if (f_open(&fp, "0:license-request.dat", FA_READ | FA_WRITE | FA_CREATE_ALWAYS) != FR_OK)
        return -1;
    int r = f_write(&fp, req, 64) == 64 ? 0 : -1;
    f_close(&fp);
    return r;
}
```

The boot routine (`0x88007504`) records the menu choice in a flag byte at `0x80FFEFFF`, then loads the region named by the descriptor to `0x90000000`, decrypts and hashes it, puts a fixed key in keyslot 12 and jumps to it. The `boot.dat` filename is stored XORed with `0xCC`.

```c
// 0x88007504
void boot(struct desc *d, u8 ofw) {
    u8 flags = ofw & ~4;
    i2c_setup();                               // 0x88007D4C: I2C 0x6B regs 0-9, 3 bytes to 0x18
    if (!(ofw & 1) && emunand_enabled)         // 0x88031034
        flags |= 4;
    *(u8 *)0x80FFEFFF = flags;                 // bit 0: original FW, bit 2: emuNAND
    dcache_flush((void *)0x80FFEFFF, 0x200);
    *(u32 *)0x6000D524 &= ~1;                  // GPIO V0 low
    boot_region(d);                            // tail call 0x88006FF0
}

// 0x88006FF0
void boot_region(struct desc *d) {
    char name[9];
    u8 hash[32], key[32] = {0};

    memcpy(name, (void *)0x88028DA8, 9);       // AE A3 A3 B8 E2 A8 AD B8 00
    for (int i = 0; i < 8; i++)
        name[i] ^= 0xCC;                       // "boot.dat"
    if (f_open(&fp, "0:boot.dat", FA_READ) != FR_OK
     || f_lseek(&fp, d->offset) != FR_OK                           // desc +0x40
     || f_read(&fp, (void *)0x90000000, d->size) != d->size)       // desc +0x44
        fail();
    f_close(&fp);

    se_set_keyslot(12, d->key, 16);            // desc +0x30
    se_set_ctr(d->ctr);                        // desc +0x20
    se_aes_ctr(12, 0x90000000, 0x90000000, d->size);
    se_sha256((void *)0x90000000, d->size, hash);
    if (memcmp(hash, d->sha256, 32) != 0)
        fail();

    *(u64 *)&key[0] = 0x0E1B7A99DAAD7D28;      // 287DADDA997A1B0E
    *(u64 *)&key[8] = 0x494EF3A1864CDD23;      // 23DD4C86A1F34E49
    se_set_keyslot(12, key, 16);
    ((void (*)(u64))0x90000000)(0x90000000);   // mov x0, #0x90000000; blr x0
}

// 0x88006FD4
void fail(void) {
    udelay(100000);
    pmic_write(0x41, pmic_read(0x41) ^ 2);  // ONOFF_CNFG1.PWR_OFF: power off
    for (;;);
}
```

Both menu entries load the same region, the one named by the descriptor slot (payload90 after the swap); only the flag byte differs. The jump is a `blr`, and `x0` holds the entry address itself.

The payload launcher (`*.bin` on the SD root) sits right after `boot`:

```c
// 0x88007564, called from 0x880030C4 when a file is selected
void launch_payload(const char *name) {
    if (f_open(&fp, name, FA_READ) != FR_OK)
        return;
    u32 n = f_size(&fp);
    if (n > 0x20000 || f_read(&fp, (void *)0xD0000000, n) != n)
        fatal();                               // 0x8800733C: 100 ms, power off
    f_close(&fp);
    i2c_setup();                               // 0x88007D4C
    memcpy((void *)0x90000000, (void *)0x88000010, 0x960);  // stub 0x88000010..0x88000970
    dcache_flush(0x90000000, 0x960);
    icache_inval(0x90000000, 0x960);
    ((void (*)(void *, u32, u64))0x90000000)((void *)0xD0000000, n, 0x10000000);
}
```

The strings and code also show NAND/BOOT0/BOOT1 backup and restore to `sxos/backup/`, emuNAND and an AutoRCM toggle.

### payload90 → payload98 + payloadA0 (real chain)

The payload90 guest loads payload98 to `0x98000000` and payloadA0 to `0xA0000000`, loads a fixed key into keyslot 12, then patches the BPMP's parked loop so that the BPMP jumps to payload98.

payload90's native code starts the guest with the two descriptors stored in its own image, then interprets it forever:

```c
// payload90 chunk 0x903071A0
void run_guest(void) {
    struct mips_state st;                 // 0x88 bytes of registers, next pc at +0x88
    memset(&st, 0, 0x88);
    st.pc    = *(u32 *)0x900C8598;        // 0x9000000C, guest_entry
    st.r[4]  = 0x900F0058;                // a0: payload98 descriptor (0xD2F960, 0xBC290)
    st.r[5]  = 0x900F00A8;                // a1: payloadA0 descriptor (0xDEBBF0, 0x6A2F0)
    for (;;)
        step(st.pc, &st);                 // 0x900D4964, never exits
}
```

The guest's `loader_main` does the whole sequence; the decoy guest's decompiles to the same code apart from addresses and its brick routine:

```c
// 0x9000000C: sp = 0x81000800; loader_main(a0, a1)

// 0x90000028
void loader_main(struct desc *p98, struct desc *pA0) {
    FIL fp;
    u8 hash[32], key[16];

    init_strings();                         // "WANNA PLAY? :)" at 0x81000800, L"boot.dat" at 0x81000810
    if (sd_init() != 0) for (;;);           // 0x90000714
    if (f_mount() != 0) for (;;);           // 0x90002230

    if (read_tpidr_el3() == 0xA3590245) {   // 0x90000448: runs mrs x0, tpidr_el3; ret on the host
        if (emmc_init_select_boot0() != 0) for (;;);
        emmc_brick("WANNA PLAY? :)");       // 0x90000440: stub here
        for (;;);
    }

    if (f_open(&fp, L"boot.dat", 0) != FR_OK)                    for (;;);
    if (f_lseek(&fp, p98->offset) != FR_OK)                      for (;;);
    if (f_read(&fp, (void *)0x98000000, p98->size) != p98->size) for (;;);
    se_set_keyslot(12, p98->key, 16);
    se_set_ctr(p98->ctr);
    se_aes_ctr(12, 0x98000000, 0x98000000, p98->size);
    se_sha256((void *)0x98000000, p98->size, hash);
    if (memcmp(hash, p98->sha256, 32) != 0) for (;;);

    if (f_lseek(&fp, pA0->offset) != FR_OK)                      for (;;);
    if (f_read(&fp, (void *)0xA0000000, pA0->size) != pA0->size) for (;;);
    se_set_keyslot(12, pA0->key, 16);
    se_set_ctr(pA0->ctr);
    se_aes_ctr(12, 0xA0000000, 0xA0000000, pA0->size);         // first layer only
    se_sha256((void *)0xA0000000, pA0->size, hash);
    if (memcmp(hash, pA0->sha256, 32) != 0) for (;;);

    memcpy(key, (void *)0x900034F4, 16);    // 3B1BC74C7EF8504798DA9950934CE982
    se_set_keyslot(12, key, 16);            // for the ARM32 layer's chunks

    // stage2 left the BPMP in hang(8) at 0x4002001C: cmp r4, #0 / bne 0x40020024
    *(u32 *)0x40020030 = 0x451D5EAB;        // over "bx lr", never executed
    *(u32 *)0x4002002C = 0x98000000;        // literal
    *(u32 *)0x40020028 = 0xE51FF004;        // ldr pc, [pc, #-4], over the bne
    for (;;);                               // 0x90000240: j .
}
```

The guest makes no host call after the patch. CPU0 stays in `step()` on the `j .` at `0x90000240`, and the BPMP leaves its loop for `0x98000000`. The instruction word is stored last, so the BPMP never runs a half-written patch.

I emulated the real layer through the patch (block 810.7 M) and ran it 590 M blocks further. CPU0 wrote nothing more, and `0xA0000000` still held only the first-layer plaintext. The harness doesn't run the BPMP, so this only rules out CPU0.

payload98 is ARM32 code for the BPMP, another game-console emulator (below). With payloadA0's second layer removed (AES-128-CTR, key `474325E4147C63092E96EA693E7D1433`, counter `0414D05A071E83B3C64C3E61C8557255`), payloadA0 is a table of 0x30-byte records, `{size, offset, base, check, sha256}`:

| Base | Size | File in `sxos/` | Content |
|---|---|---|---|
| `0xBFCF0000` | `0x2910` | `patcher/pk11_patcher` | package1 patcher (BPMP, ARM/Thumb) |
| `0xBFD00000` | `0x1E10` | `patcher/kip_patcher` | package2 patcher, runs in the secure monitor |
| `0xBFE00000` | `0x5880` | `patcher/kernel_patcher` | SX region: runtime data and two kernel payloads |
| `0xBFE05880` | `0x42920` | `firmware/kip_loader` | KIP `Loader` |
| `0xBFE481A0` | `0xA2B0` | `firmware/kip_sm` | KIP `sm` |
| `0xBFE52450` | `0x13380` | `firmware/kip_fsmitm` | KIP `y so salty` (fs_mitm) |

File names follow the [public unpacker](https://gist.github.com/hexkyz/cef102e45cea2cfba1350c7c42199983). `kip_patcher` and `kernel_patcher` are misnomers.

The records start at offset 0, with no count:

```c
// payloadA0 after both layers, offset 0
struct a0_record {          // 0x30 bytes, six of them at 0x00..0x120
    u32 size;
    u32 offset;             // from the start of payloadA0; first blob at 0x400
    u32 base;               // load address
    u32 check;              // not CRC-32, not a byte or word sum
    u8  sha256[32];         // SHA-256 of payloadA0[offset:+size]; all six match
};
```

payload98 emulates a Watara Supervision running the 64 KiB ROM "Kabi Island - Gold in Island (USA, Europe)" (CRC-32 `2BC03096`, SHA-1 `517154E5…90EE`, matching No-Intro):

```c
// 0x9809F378: clear .bss, empty init_array (0x9809F8A0..0x9809F8A0), then:
// 0x9809E920
void main(void) {
    u32  rom_size = *(u32 *)0x980A8000;        // 0x10000
    u8  *rom      = *(u8 **)0x980B8108;        // 0x980A8108: 64 KiB 65C02 image
    if (rom_size == 0x8000)
        for (;;);
    sv_init(rom, rom_size);                    // chunk 0x9834BEC0
    for (;;) {
        sv_buttons = 0;                        // 0x980CB9D5: no input
        sv_exec((u16 *)0x980BC424);            // chunk 0x983304B0
    }
}

// chunk 0x9834BEC0
void sv_init(u8 *rom, u32 size) {
    lower_bank = rom;                                       // 0x980CB9D8
    upper_bank = rom + (size == 0x10000 ? 0xC000 : 0x4000); // 0x980D9B24
    memset(ram  /* 0x980D300D */, 0, 0x2000);
    memset(vram /* 0x980CB9E4 */, 0, 0x2000);
    palette = { 0x7BDE, 0x5294, 0x294A, 0x0000 };           // 4 greys, RGB555
    reset_6502(&cpu);                                       // chunk 0x98338AD0: P = 0x22, S = 0xFF,
                                                            // PC = rd(0xFFFC) | rd(0xFFFD) << 8
}

// chunk 0x983304B0
void sv_exec(u16 *line) {
    for (int y = 0; y < 3; y++, line += 160) {
        timer_exec(256);                       // 0x983476F0, may raise IRQ
        run_6502(&cpu);                        // 0x9835C7F0, 0x29A00 bytes, opcode handlers are chunks
        render_line(y, line);                  // 0x98396EB0: 2 bpp VRAM line -> 160 RGB555 pixels
    }
    if (rd(0x2026) & 1)
        int_6502(&cpu, INT_NMI);               // 0x98317F90(cpu, 2)
}

// chunk 0x983519D0: the CPU's whole address space
u8 rd(u16 a) {
    switch (a >> 12) {
    case 0x0: case 0x1: return ram[a];                     // 0x980D300D
    case 0x2: case 0x3: return io_read(a);                 // 0x98329450
    case 0x4: case 0x5: return vram[a & 0x1FFF];
    case 0x6: case 0x7: return rom[a & 0x1FFF];
    case 0x8: ... 0xB:  return lower_bank[a & 0x3FFF];     // write to 0x2026 switches it
    default:            return upper_bank[a & 0x3FFF];
    }
}
```

The register layout, bank arithmetic and `reset_6502` match [Potator](https://sourceforge.net/projects/potator/) and Marat Fayzullin's M6502 core, which are likely the source.

payloadA0's second-layer counter and key sit in payload98's data, at `0x980B8130` and `0x980B8140`, directly after the ROM pointer and nine UART/SDMMC clock-and-reset descriptors (`0x980B8108..0x980B812C`). No instruction or pointer refers to them. The only read in that block is `main`'s load of the ROM pointer.

I haven't found the code that removes payloadA0's second layer and copies the records to `0xBFCF0000…`. The key bytes have no visible reference, and neither ARM32 layer touches the table on any path I could read. payload80 hid its real work inside its Game Boy interpreter's opcode handlers, and the 6502 handlers here are chunks too, so that is the first place I'd look. So far it is the one open link in the chain from payload90 to the package1 patcher.

### Decoy chain

Same structure, different content. The decoy table holds a package1.1 patcher at `0x4003D000`, a 0x3B0-byte blob at `0xBFD00000`, a 0x3010-byte blob at `0xBFE00000` that is zero apart from two small AArch64 stubs at `+0x100`, and a size-prefixed KIP named `NXTX` containing `"Hello world from kip!"`.

The bootloader reaches the decoy only if it is handed the static descriptor, i.e. payload80's native code did not run. It seems to be a trap for loaders built from a static dump.

The decoy's native code launches its guest the same way, with `a0 = 0x900F02B0` (decoy ARM32 layer, `0xB774C0`, size `0xBC3C0`) and `a1 = 0x900F0300` (table, `0xC33880`, size `0x65C0`). Its `loader_main` is the code above, with the key at `0x900037B8` and a real brick routine.

With the second layer removed (key `1E657E35A77DCF4333D2ADF8897295A5`, counter `BBD2131FAA60AEDD35FB81A983FA9F13`), the table it leaves at `0xA0000000` is:

```c
// decoy table after both layers, 0x65C0 bytes
struct decoy_table {
    u8 hdr[0x10];                       // 87929F21 109110C0 960EA70C C1A3EA7F; meaning unknown
    struct {
        u32 size, offset, base, check;  // offset from table start
    } rec[4];                           // +0x10
    u8 sha256[4][32];                   // +0x50, all four match
};
// rec[0] 0x21B0 @ 0x0100 -> 0x4003D000   package1.1 patcher
// rec[1] 0x03B0 @ 0x22B0 -> 0xBFD00000
// rec[2] 0x3010 @ 0x2660 -> 0xBFE00000   0x60 non-zero bytes at +0x100 (two stubs)
// rec[3] 0x0F44 @ 0x5670 -> 0xBFE03010   u32 0xF44, then KIP1 "NXTX"
```

The decoy ARM32 layer (`0xB774C0`) is the same Supervision emulator running the same ROM (bytes identical), with a different chunk layout (`main` `0x9809F010`, `sv_init` `0x98384470`, `sv_exec` `0x9839758C`). The decoy table's counter and key, at `0x980B825C` and `0x980B826C`, are also unreferenced. Nothing parses the decoy table either.

## Obfuscation

### Self-decrypting chunks

All five native layers (payload80, the real and decoy `0x90000000` layers, and the real and decoy ARM32 layers) use the same scheme. A protected function is stored as AES-128-CTR ciphertext at image offset `X`. Each call site decrypts it to `X + 0x300000` through the SE (keyslot 12), calls it and then scrubs it.

Each call site embeds four 32-bit constants, `c0..c3`. `c0` and `c1` go to the TSEC Falcon (in `RM` and `OS`, command `0xBAE00001` in `MAILBOX0`) and come back transformed by a function `T`. `c2` makes a round trip through `MAILBOX1` unchanged, and `c3` never leaves the CPU. The CTR counter is `(T(c0,c1), c2, c3)`: four little-endian words read as one big-endian 128-bit value.

A payload80 call site that decrypts the 0x260-byte chunk at `0x80303F50` (the integrity branch is left for Integrity-keyed chunks):

```c
// 0x80155204: calls the chunk at 0x80303F50 (ciphertext at image offset 0x3F50)
void call_80303F50(void) {
    u32 c0 = 0x01A8B076, c1 = 0xBA70AB4E, c2 = 0xC220E9B6, c3 = 0xC97C2755;
    u32 dst  = 0x80303F50;
    u32 src  = dst - 0x300000;                   // 0x80003F50
    u32 size = 0x803041B0 - dst;                 // 0x260: start of the next chunk

    FALCON_RM       = c0;                        // 0x54501084
    FALCON_OS       = c1;                        // 0x54501080
    FALCON_MAILBOX1 = c2;                        // 0x54501044
    FALCON_MAILBOX0 = 0xBAE00001;                // 0x54501040
    while (FALCON_MAILBOX0 == 0xBAE00001);

    SE_CRYPTO_LINEAR_CTR[0] = FALCON_RM;         // 0x70012308  T(c0,c1)[0]
    SE_CRYPTO_LINEAR_CTR[1] = FALCON_OS;         // 0x7001230C  T(c0,c1)[1]
    SE_CRYPTO_LINEAR_CTR[2] = FALCON_MAILBOX1;   // 0x70012310  c2
    SE_CRYPTO_LINEAR_CTR[3] = c3;                // 0x70012314

    struct se_ll in  = { 0, src, size };         // { entries - 1, address, size }
    struct se_ll out = { 0, dst, size };
    se_aes_ctr(&in, &out, size);
    icache_inval(dst, size);
    isb();
    msr_daifset(0xF);
    while (TIMERUS_CNTR_1US < 0x65);             // 0x60005010
    ((void (*)(void))dst)();

    for (int i = 0; i < 4; i++)                  // scrub
        SE_CRYPTO_LINEAR_CTR[i] += 1;
    se_aes_ctr(&in, &out, size);                 // dst now holds garbage
    icache_inval(dst, size);
    isb();
    msr_daifset(0xF);
}

// inlined at every site
void se_aes_ctr(struct se_ll *in, struct se_ll *out, u32 size) {
    SE_SPARE             = 1;                    // 0x7001280C
    SE_CONFIG            = 0x1000;               // 0x70012014: AES encrypt, output to memory
    SE_CRYPTO_CONFIG     = 0x0C00091E;           // 0x70012304: keyslot 12, linear counter, +1 per block
    SE_CRYPTO_LAST_BLOCK = (size >> 4) - 1;      // 0x70012318
    // ... dc civac over in, out and the source range
    SE_IN_LL_ADDR  = (u32)in;                    // 0x70012018
    SE_OUT_LL_ADDR = (u32)out;                   // 0x70012024
    SE_ERR_STATUS  = SE_ERR_STATUS;              // 0x70012804, write back to clear
    SE_INT_STATUS  = SE_INT_STATUS;              // 0x70012010
    SE_OPERATION   = 1;                          // 0x70012008: START
    while (!(SE_INT_STATUS & 0x10));             // OP_DONE
    // ... dc civac over the output range
}
```

The scrub doesn't zero the chunk: it decrypts the same ciphertext a second time with every counter word incremented.

`T` runs on the Falcon as bytecode. It is TEA's decrypt cut to three rounds, with `+` where TEA uses `^`:

```c
// Falcon bytecode 0x3C (stage2 0x6114), key at bytecode 0x2FC (stage2 0x63D4)
// k = { 0xBA541EDA, 0x0D03062D, 0x7D909220, 0xB03D81CD }
void T(u32 v[2], const u32 k[4]) {
    u32 v0 = v[0], v1 = v[1];
    u32 sum = 0x00F5D3F9, delta = 0x0051F153;    // sum = 3 * delta
    for (int i = 0; i < 3; i++) {
        v1 -= ((v0 << 4) + k[2]) + (v0 + sum) + ((v0 >> 5) + k[3]);
        v0 -= ((v1 << 4) + k[0]) + (v1 + sum) + ((v1 >> 5) + k[1]);
        sum -= delta;
    }
    v[0] = v0;
    v[1] = v1;
}
```

Chunks can be nested. I followed them statically and every chunk decrypted: 116 in payload80, 34 in each `0x90000000` layer and 163 in each ARM32 layer.

AES-CTR has no integrity check, so the test is on the plaintext. An AArch64 chunk passes when at least 90% of the words in its first 0x1000 bytes decode as valid instructions; ciphertext decodes at roughly 35%. Almost any word decodes as ARM32, so the ARM32 layers are tested on entropy instead: the first 0x200 bytes must come in under 6.8 bits per byte. Where a site offers more than one candidate for `c0..c3`, the best-scoring one is kept.

Keyslot 12 holds a different key in each kind of layer:

| Layer | Keyslot 12 | Set by |
|---|---|---|
| payload80 | `C46F64F4BEC6FC861BCF2ADFFBE76FA0` | stage2 |
| `0x90000000` layers | `287DADDA997A1B0E23DD4C86A1F34E49` | bootloader |
| ARM32 layers | `3B1BC74C7EF8504798DA9950934CE982` | preceding layer's guest |

### Falcon VM

The Falcon code in stage2 (offset `0x100`, 0xAAB bytes) isn't a cipher. It's an interpreter for SH-4 code whose top opcode nibble is permuted; the low 12 bits keep SH-4's encodings (`rts` is `0xC00B`, SH `0x000B`). Its bytecode (stage2 `0x60D8`, 0x310 bytes) implements `T`.

The firmware keeps the VM's state in DMEM and runs one 16-bit word per `step`:

```c
// Falcon 0x98B (0x0 sets sp from HWCFG and branches here)
// DMEM: bytecode at 0, VM r0..r15 at 0x2000, pc 0x2040, pr 0x2044, T 0x2048
void falcon_main(void) {
    iowr(MAILBOX1, 0xDEAD);
    iowr(MAILBOX0, 0xDEAD0004);                  // 0x2FF: announce, then wait for the host
    while (iord(MAILBOX0) == 0xDEAD0004);
    memset(&dmem[0x2000], 0, 0x4C);              // 0x4F
    for (;;)
        step(vm.pc);
}

// 0x9B0
void step(u32 pc) {
    u16 w = *(u16 *)&dmem[pc];
    struct insn d = decode(w);                   // 0x915: d12, d8, n = w>>8 & 0xF, m = w>>4 & 0xF, f4 = w & 0xF
    switch (w >> 12) {                           // VM nibble   SH-4 group
    case 0x0: op_0(&d); break;                   // 0x4EF       0x9  mov.w @(disp,PC),Rn
    case 0x2: op_2(&d); break;                   // 0x063       0x1  mov.l Rm,@(disp,Rn)
    case 0x3: op_3(&d); break;                   // 0x6FC       0x4  dt, shll2/8, shlr8, shld, jsr, jmp, sts.l/lds.l pr
    case 0x4: op_4(&d); break;                   // 0x5FB       0x2  mov.b/mov.l Rm,@Rn, mov.l Rm,@-Rn, tst, and, or
    case 0x5: op_5(&d); break;                   // 0x183       0x8  mov.b R0,@(disp,Rm), mov.b @(disp,Rm),R0, bt, bf, bf/s
    case 0x7: op_7(&d); break;                   // 0x6C1       0xD  mov.l @(disp,PC),Rn
    case 0x9: op_9(&d); break;                   // 0x93F       0xA  bra
    case 0xA: op_a(&d); break;                   // 0x4B5       0x7  add #imm,Rn
    case 0xB: op_b(&d); break;                   // 0x54A       0x3  cmp/eq, cmp/hi, cmp/gt, sub, add
    case 0xC: op_c(&d); break;                   // 0x3F3       0x0  nop, rts, sleep (= syscall), @(R0,Rn) moves
    case 0xD: op_d(&d); break;                   // 0x3BF       0xE  mov #imm,Rn
    case 0xE: op_e(&d); break;                   // 0x09B       0x6  mov, mov.l @Rm(+),Rn, neg, extu.b
    case 0xF: op_f(&d); break;                   // 0x017       0x5  mov.l @(disp,Rm),Rn
    default:  fault(0xFFFFFFFF);                 // 0x1, 0x6, 0x8 unused
    }
    // each handler ends with vm.pc += 2 (0x5EE) or sets vm.pc; delayed branches
    // first run the slot with a recursive step(vm.pc + 2)
}

// 0xA78
void fault(u32 code) {
    iowr(RM, code);
    iowr(OS, vm.pc);
    iowr(MAILBOX1, *(u16 *)&dmem[vm.pc]);
    iowr(MAILBOX0, 0xDEAD0001);
    halt();                                      // Falcon exit
}

// 0x352: SH `sleep` (VM 0xC01B)
void syscall(void) {
    if (vm.r[0] == 0x50)
        iowrs(vm.r[4], vm.r[5]);
    else if (vm.r[0] == 0x51)
        vm.r[0] = iord(vm.r[4]);
    else {                                       // hand off to the host
        iowr(MAILBOX1, vm.r[0]); iowr(OS, vm.r[4]); iowr(RM, vm.r[5]);
        iowr(MAILBOX0, 0xDEAD0002);
        while (iord(MAILBOX0) == 0xDEAD0002);
    }
}
```

The bytecode's main loop is the service the call sites talk to:

```c
// bytecode 0x1B4 (stage2 0x628C), called from 0x0 with r15 = 0x2000
void vm_main(void) {
    for (;;) {
        u32 cmd = iord(MAILBOX0);
        if (cmd == 0xBAE00000) {
            iowr(MAILBOX0, 0xCAFE0000);
        } else if (cmd == 0xBAE00001) {
            u32 tag  = iord(MAILBOX1);
            u32 v[2] = { iord(RM), iord(OS) };   // c0, c1
            T(v, key);                           // 0x3C, key at 0x2FC
            iowr(MAILBOX1, tag);
            iowr(OS, v[1]);
            iowr(RM, v[0]);
            iowr(MAILBOX0, 0xCAFE0001);
        } else if (cmd == 0xBAE0DEAD) {
            return;                              // returns to 0x8, an rts that jumps to itself
        }
    }
}
```

The bytecode has SH GCC-style frames (`mov.l r14,@-r15`, `sts.l pr,@-r15`), so it was probably compiled with an SH toolchain and then had its top nibbles remapped.

The handlers deviate from SH in three places:

- `mov.b @(disp,Rm),R0` tests bit 7 of the displacement instead of the loaded byte, so it always zero-extends.
- `mov.b R0,@(disp,Rm)` stores 32 bits.
- `mov.b Rm,@(R0,Rn)` stores the byte `Rn + R0` at `@Rm`.

### Integrity-keyed chunks

Many call sites first read `TIMERUS_CNTR_1US` (`0x60005010`). When `(value & 0x3F) == 7`, the site SHA-256s a range of its own image through the SE and XORs the first 16 bytes of the digest with a stored constant to get `c0..c3`. Otherwise it loads the same four values as plain constants. On a patched image, each site therefore produces garbage code about once every 64 passes.

This site in the decoy ARM32 layer (`0xB774C0`) decrypts the chunk at `0x98373258`:

```c
// 0x9831987C: c = sha256(image[0x1668:+0x9364D])[:16] ^ image[0xBA7A0:+16]
u32 c[4];
if ((TIMERUS_CNTR_1US & 0x3F) == 7) {            // 0x60005010
    struct se_ll in  = { 0, 0x98001668, 0x9364D };
    struct se_ll out = { 0, 0, 0 };
    SE_CONFIG         = 0x05003004;              // 0x70012014: SHA-256 into SE_HASH_RESULT
    SE_SHA_CONFIG     = 1;                       // 0x70012200
    SE_SHA_MSG_LENGTH = 0x9364D << 3;            // 0x70012204, bits; upper words 0
    SE_SHA_MSG_LEFT   = 0x9364D << 3;            // 0x70012214
    se_run(&in, &out);                           // IN/OUT_LL, clear status, OPERATION = 1, wait

    u8 digest[32];
    for (int i = 0; i < 8; i++)
        put_be32(&digest[4 * i], SE_HASH_RESULT[i]);   // 0x70012030
    const u32 *x = (const u32 *)0x980BA7A0;
    for (int i = 0; i < 4; i++)
        c[i] = get_le32(&digest[4 * i]) ^ x[i];
} else {
    c[0] = 0xE4FD651B;  c[1] = 0x8BFE2ADC;
    c[2] = 0x4ED6BDF1;  c[3] = 0x038E2DF9;
}
FALCON_RM = c[0];  FALCON_OS = c[1];  FALCON_MAILBOX1 = c[2];
FALCON_MAILBOX0 = 0xBAE00001;
// ... counter, decrypt, call, scrub as in Self-decrypting chunks;
//     the wait before the call runs in SYS mode with IRQ/FIQ off (msr cpsr_c, #0xDF)
```

I verified the scheme at this site, at two sites in the real ARM32 layer and at one in payload80, so it isn't ARM32-only. payload80's AArch64 sites use the same template: at `0x80155204`, the call site under Self-decrypting chunks, `sha256(image[0xB74:+0x13D0FA])[:16] ^ image[0x171A70:+16]` gives exactly its fallback constants `01A8B076 BA70AB4E C220E9B6 C97C2755`.

The ARM32 layers reference 163 of these hash ranges. The first ~0x5ED0 bytes of each ARM32 image are high-entropy and are only ever used as hash input; they look like filler.

### MIPS guests

Each AArch64 layer, and the Loader KIP, contains an interpreter, `step(pc, state)`, for a little-endian MIPS32 program. The guest's words are stored XORed with `table[(pc >> 2) & 0x3F]`, and the primary opcodes and `SPECIAL` functs are permuted differently in each layer. The interpreter also differs from standard MIPS in three ways:

- Byte and halfword loads zero-extend.
- Set-less-than-immediate is an unsigned compare against a zero-extended immediate.
- One funct exits to a native service and then resumes, like `syscall`.

Running single instructions through a layer's own interpreter under Unicorn, and matching what changed against MIPS semantics, recovers its permutation; the program can then be rewritten as standard MIPS.

| Guest | `step` | XOR table | Code |
|---|---|---|---|
| payload80 | `0x80162820` | `0x80150F20` | `0x80000018–0x80003D90` |
| payload90 | `0x900D4964` | `0x900CE660` | `0x9000000C–0x900034F4` |
| decoy `0xA81750` | `0x900DD7FC` | `0x900D8F10` | `0x9000000C–0x900037B8` |
| Loader KIP | `0xFFFFFFFFD000FE84` | `0xFFFFFFFFD00561C4` | guest `0x0–0x2A30` at host `0xFFFFFFFFD00634B8` |

payload80's `step` with the flattening resolved (opcode numbers are payload80's):

```c
// 0x80162820
struct vm { u32 r[32], hi, lo; u32 pc; };      // pc at +0x88; words 32/33 presumably hi/lo

void step(u32 pc, struct vm *s) {
    u32 insn = *(u32 *)pc ^ xor_table[(pc >> 2) & 0x3F];   // 64 words at 0x80150F20
    u32 rs = insn >> 21 & 0x1F, rt = insn >> 16 & 0x1F, rd = insn >> 11 & 0x1F;

    switch (insn >> 26) {                      // jump table 0x80150628
    case 16:                                   // = lui
        s->r[rt] = insn << 16;
        s->pc += 4;
        break;
    case 58:                                   // = SPECIAL
        switch (insn & 0x3F) {                 // jump table 0x80150828 (functs 2..63)
        case 3:                                // = jr
            step(s->pc + 4, s);                // delay slot first, by recursion
            s->pc = s->r[rs];                  // rs read after the slot ran
            break;
        case 14:                               // = or
            s->r[rd] = s->r[rs] | s->r[rt];
            s->pc += 4;
            break;
        case 63:                               // = syscall
            host_service(s);
            s->pc += 4;
            break;
        // ... 19 more functs
        }
        break;
    // ... 20 more primary opcodes
    }
    // an opcode or funct without a handler never returns: no state matches
}

// 0x80163770: SPECIAL funct 63
void host_service(struct vm *s) {
    u32 a0 = s->r[4], a1 = s->r[5];
    switch (s->r[2]) {                                 // $v0
    case 0xB12440C0: dcache_flush(a0, a1); break;      // 0x80164A78
    case 0xCA44E2FD: icache_inval(a0, a1); break;      // 0x80164AF0
    case 0xD067BBBA: ((void (*)(void))a0)(); break;
    case 0x03E2C710: ((void (*)(u32))a0)(a1); break;
    case 0x6FA6D8CF: case 0x4EA5EEA2:
    case 0x3F2BE1C7: case 0x1C4240F9: break;           // accepted, no effect
    default: for (;;);
    }
}
```

The ARM32 layers have no guest. Their logic is native code inside chunks.

## The brick routine

The working copy is in the decoy `0xA81750` guest at `0x90000504`. The copies in payload80 (`0x80000560`) and payload90 (`0x90000440`) are stubs. payload90's guest still has the trigger comparison but none of the LFSR constants.

### Trigger

The guest `loader_main` (`0x90000028`) reads `TPIDR_EL3`. If it holds `0xA3590245`, the guest runs the routine and hangs. The decoy layer's native code (`0x90384F5C`) writes that value when `TPIDR_EL3` doesn't hold payload80's marker, `0xE31CDFA7`. The routine therefore only runs when the decoy chain was booted and payload80's native code did not run. In emulation, neither happens on an unmodified boot.

The native half is one state block inside the flattened function at `0x90308D90`, which is a single 0xAD614-byte chunk. With the states resolved:

```c
// 0x90384F5C (decoy native), reached from state 0x504D471F at 0x90366774
void set_trap_marker(void) {
    if (tpidr_once == 0) {                       // 0x900F5D74; values 1 and 2 take other paths
        if (read_tpidr_el3() == 0xE31CDFA7)      // 64-bit cmp, constant at 0x900D2F14
            write_tpidr_el3(0x00189B3A);         // state 0xB13691A2, 0x9030A1E4
        else
            write_tpidr_el3(0xA3590245);         // state 0x97249036, 0x90309490
        tpidr_once = 1;
    }
}
```

The guest only checks the marker after the SD card is initialized and its FAT volume is mounted:

```c
// 0x90000028 (decoy guest)
void loader_main(struct desc *a, struct desc *b) {
    init_strings();                          // "WANNA PLAY? :)" at 0x81000800, L"boot.dat" at 0x81000810
    if (sd_init() != 0)                      // 0x900009F0, SDMMC1 (0x700B0000)
        for (;;);
    if (f_mount() != 0)                      // 0x900024F8
        for (;;);

    if (read_tpidr_el3() == 0xA3590245) {    // 0x9000007C
        if (emmc_init_select_boot0() != 0)   // 0x90000270
            for (;;);
        emmc_brick((char *)0x81000800);      // 0x90000504, return value ignored
        for (;;);
    }
    // ... load 0x98000000 / 0xA0000000, park the BPMP (see "payload90 → payload98 + payloadA0")
}

// 0x90000724
u32 read_tpidr_el3(void) {
    u32 code[4];                             // only the first two words are written
    code[0] = 0xD53ED040;                    // mrs x0, tpidr_el3
    code[1] = 0xD65F03C0;                    // ret
    dcache_flush(code, 16);                  // $v0 = 0xF6669AFE
    icache_inval(code, 16);                  // $v0 = 0x0CEE3D2A
    return host_call(code);                  // $v0 = 0x84EE9A3C
}
```

The service magics differ from payload80's. In the decoy's `step()`, `0xF6669AFE` runs `dc civac` (`0x900E0F84`), `0x0CEE3D2A` runs `ic ivau` (`0x900E0FFC`) and `0x84EE9A3C` does `blr a0` (`0x900DF594`).

payload90's native layer contains the same block: the `mrs` is at `0x9038FA74`, the writes are at `0x9034E8A0` (`0xA3590245`) and `0x9034CAE8` (`0x00189B3A`), and the once-flag is at `0x900F5B24`. payload90's guest makes the same comparison at `0x9000007C`. On a match, it runs `emmc_init_select_boot0` and then the stub at `0x90000440` (`jr $ra; move $v0, $zero`), and hangs. It selects BOOT0 but writes nothing.

### Behavior

1. Before the call, `loader_main` initializes the eMMC, selects BOOT0 and sets an 8-bit bus on card and host.
2. Each of the four BCT copies in BOOT0 whose bytes `0x10–0x1F` are all zero is XORed with a Galois LFSR stream and written back.
3. SDCLK is slowed, and the card returns to the user partition, a 1-bit bus and a 16-byte block length.
4. `CMD42` sets the password `"WANNA PLAY? :)"` and locks the card.
5. `CMD13` checks `CARD_IS_LOCKED`, then the 512-byte block length is restored.

Every command goes to SDMMC4 (`0x700B0600`):

```c
// 0x90000270
int emmc_init_select_boot0(void) {
    // ... host init (0x90000C90), CMD0, CMD1 0x40FF8080 up to 20001 times,
    //     CMD2 (CID -> 0x81000028), CMD3 RCA 1, CMD9, CMD7, CMD13, CMD16 512, CMD13
    if (emmc_cmd(6, 0x03B30100)) return -10; // EXT_CSD[179] PARTITION_CONFIG = 1 (BOOT0)
    if (emmc_cmd(6, 0x03B70200)) return -11; // EXT_CSD[183] BUS_WIDTH = 2 (8-bit)
    sdhci_set_bus_width(&emmc, 2);           // host 8-bit
    sdhci_set_clock_div(&emmc, 1);           // HOST_CLOCK_CONTROL[15:8]
    return 0;
}

// 0x90000504
int emmc_brick(const char *pwd) {
    u8 blk[0x204];                           // only 16 bytes are sent

    scramble_boot0_bcts();                   // 0x90000440
    sdhci_set_clock_div(&emmc, 64);          // slows SDCLK (was 1)
    if (emmc_cmd(6, 0x03B30000)) return -10; // PARTITION_CONFIG = 0 (user area)
    if (emmc_cmd(6, 0x03B70000)) return -1;  // BUS_WIDTH = 0 (1-bit)
    sdhci_set_bus_width(&emmc, 0);
    if (emmc_cmd(16, 16)) return -2;         // SET_BLOCKLEN 16

    blk[0] = 0x05;                           // SET_PWD | LOCK_UNLOCK
    blk[1] = 14;                             // PWD_LEN
    for (int i = 0; i != 14; i++)
        blk[2 + i] = pwd[i];                 // "WANNA PLAY? :)"
    if (emmc_write_data(42, 0, blk, 1, 16))  // CMD42, cmd word 0x2A220003
        return -3;

    if (emmc_cmd(13, 0x10000)) return -4;    // SEND_STATUS, RCA 1
    if (!(emmc_response() & 0x02000000))     // R1 bit 25: CARD_IS_LOCKED
        return -5;
    if (emmc_cmd(16, 512)) return -6;
    return 0;
}

// 0x90000440
void scramble_boot0_bcts(void) {
    u8 *buf = (u8 *)0x40000100;              // IRAM
    for (u32 off = 0; off != 0x10000; off += 0x4000) {  // BCTs at 0x0/0x4000/0x8000/0xC000
        emmc_read(buf, off >> 9, 20);        // 0x9000065C: CMD18, LBA 0/0x20/0x40/0x60, 0x2800 bytes
        int zeros = 0;
        for (u8 *p = buf + 0x10; p != buf + 0x20; p++)
            zeros += (*p == 0);
        if (zeros == 16) {
            lfsr_xor((u32 *)buf);            // 0x900006DC
            emmc_write(buf, off >> 9, 20);   // 0x9000069C: CMD25, same LBA
        }
    }
}

// 0x900006DC
void lfsr_xor(u32 *w) {
    u32 s = 0x581A241F;                      // Galois LFSR seed
    for (; w != (u32 *)0x40002900; w++) {    // 0xA00 words
        u32 lsb = s & 1;
        s >>= 1;
        if (lsb)
            s ^= 0x93B39B1B;
        *w ^= s;
    }
}
```

Each copy is XORed with the same keystream, because the LFSR is reseeded on every call. The first word uses the stepped state, not the seed.

The XOR is its own inverse and the password is known, so with external eMMC access both steps should be reversible.

I confirmed the behavior in emulation with `TPIDR_EL3` set to `0xA3590245`, by logging every command the guest sent to the eMMC model. The model returns zeros for every read, so the zero-byte test in step 2 always passed there. I didn't check it against a real BOOT0 dump.

## Patching Horizon

SX OS doesn't modify Nintendo's boot chain on disk. It runs the chain as-is and patches each stage in memory as control passes from one to the next: package1 loader → PK11 (NX bootloader, secure monitor) → package2 (kernel, INI1).

### package1 patcher (`0xBFCF0000`, BPMP)

The patcher is three images, each linked at the address it runs from.

**Stage A** runs in place and reads the boot flags from `0x80FFEFFF` (bit 0 = original FW, bit 1 = reload).

- If bit 1 is set, it brings up the eMMC and re-reads the BCT and package1 from BOOT0. The BCT goes to IRAM `0x40000100` with byte `+0x210` set to `0xF7`. package1 goes to the BCT's load address.
- It finds one Thumb function in package1ldr by pattern and replaces it with `bx lr`.
- Unless booting the original firmware, it overwrites 8 bytes starting 4 bytes before package1ldr's exit sequence (`pop {r4}; pop {r3}; bx r3; bx r0`) with `ldr r7,[pc]; bx r7; .word 0x40008000`.
- It copies stage B to IRAM `0x40008000` and jumps to package1.

The BPMP layer enters at `0xBFCF0000` in ARM state (`msr cpsr_c, #0xDF; sp = 0x40008000`) and switches to Thumb:

```c
// 0xBFCF0018
void stageA_main(void) {
    u8  flags = *(u8 *)0x80FFEFFF;
    u8 *bct   = (u8 *)0x40000100;              // left there by the boot ROM

    if (flags & 2) {                           // reload
        if (emmc_init_select_boot0() != 0)     // SDMMC4, CMD6 0x03B30100
            for (;;);
        memset(bct, 0xAA, 0x2800);
        emmc_read(bct, 0, 20);                 // BOOT0 sectors 0..19
        bct[0x210] = 0xF7;                     // 0x40000310
    }
    u32   start = *(u32 *)(bct + 0x2334);      // bootloader start block
    u32   len   = *(u32 *)(bct + 0x233C);
    u8   *load  = *(u8 **)(bct + 0x2340);
    void (*entry)(void) = *(void **)(bct + 0x2344);

    gpio_write(168, 0);                        // 0xBFCF014C
    if (flags & 2)
        emmc_read(load, (start * 32) & 0x7FFFFF, (len + 0x1FF) >> 9);

    // push {r4-r6,lr}; sub sp,#0x28; ldr r1,[pc,#0x84]; movs r2,#0x1C; mov r0,sp
    static const u16 stub_pat[] = { 0xB570, 0xB08A, 0x4921, 0x221C, 0x4668, 0 };  // 0xBFCF28D4
    u16 *p = find_thumb_pattern(load, len, stub_pat);  // 2-byte steps, 0xCCCC = wildcard
    if (p)
        *p = 0x4770;                           // bx lr

    if (!(flags & 1)) {                        // not original firmware
        // pop {r4}; pop {r3}; bx r3; bx r0
        static const u16 exit_pat[] = { 0xBC10, 0xBC08, 0x4718, 0x4700, 0 };     // 0xBFCF28E0
        u16 *e = find_thumb_pattern(load, len, exit_pat);
        if (!e) for (;;);
        u16 *t = e - 2;                        // 4 bytes before pop {r4}
        if ((u32)t & 2)
            *t++ = 0x46C0;                     // nop, so the literal is word-aligned
        t[0] = 0x4F00;                         // ldr r7, [pc, #0]
        t[1] = 0x4738;                         // bx r7
        *(u32 *)(t + 2) = 0x40008000;          // overwrites pop {r4}; pop {r3}
    }
    memcpy((void *)0x40008000, (void *)0xBFCF0764, 0x2170);  // stage B
    entry();                                   // bx r3 into package1ldr
}
```

Only the exit pattern is required. If the stub pattern isn't found, package1ldr runs with that function intact.

**Stage B** is entered from package1ldr once PK11 has been decrypted. It checks for `'PK11'` at `0x40014000` first.

- Re-runs the pinmux, I2C, PMIC and SDRAM configuration. The sequence matches [hekate](https://github.com/CTCaer/hekate)'s `sdram_init`.
- Copies the package2 patcher from `0xBFD00000` to IRAM `0x40010000`.
- For emuNAND, if there's an extent table at `0xBFE00140`, it copies 0x200 bytes of the table and hooks three Thumb routines in PK11: sdmmc read, sdmmc write and command setup.
- Makes four pattern patches to the AArch64 secure monitor: an early trampoline to a small stub in IRAM (`0x40011C90`), two trampolines into the package2 patcher (`0x1C1010018` and `0x1C101004C`), and one `mov x8,#1`. Between the first and the other three, it replaces one more Thumb function in PK11 with `bx lr`.
- Hangs if any of these patterns isn't found, including the three sdmmc ones when emuNAND is off.

Stage B's ARM entry at `0x40008000` is `bl stageB_main; bx r4`, so it resumes at whatever address package1ldr held in `r4` when it reached the trampoline.

With the hook-pointer and header values filled in:

```c
// 0x40008048
void stageB_main(void) {
    u8 *pk11 = (u8 *)0x40014000;
    if (*(u32 *)pk11 != 0x31314B50) for (;;);  // "PK11"
    u32 size = *(u32 *)0x40013FE0;

    pinmux_config_i2c_and_power();
    clock_enable_i2c5();
    i2c_init(&i2c5);                           // 0x7000D000
    sdram_init();                              // PMIC 0x3C: reg 0x22 = 5, reg 0x17 = 0x28, then EMC/MC

    u32 *pk2 = (u32 *)0x40010000;
    memcpy(pk2, (void *)0xBFD00000, 0x1E10);  // blob[0] + *(u32 *)(blob + blob[0]) = 0x1C80 + 0x190
    memcpy((void *)0x40013500, nxbl_hook_image, 0x340); // always, emuNAND or not
    u32 *stub = (u32 *)((u8 *)pk2 + pk2[0]);           // 0x40011C80

    u16 *rd  = find_thumb_pattern(pk11, size, rd_pat);
    u16 *wr  = find_thumb_pattern(pk11, size, wr_pat);
    u16 *cmd = find_thumb_pattern(pk11, size, cmd_pat);
    if (!rd || !wr || !cmd) for (;;);

    if (*(u32 *)0xBFE00140 != 0) {             // extent 0 has a sector count
        memcpy(emunand_extents /* 0x4001363C */, (void *)0xBFE00140, 0x200);
        if ((u32)rd & 2) *rd++ = 0x46C0;       // nop
        if ((u32)wr & 2) *wr++ = 0x46C0;
        u16 *c = cmd + 1;                      // after push {r4}
        if ((u32)c & 2) {
            *wr = 0x46C0;                      // sic: lands on wr and is overwritten below;
            c = cmd + 2;                       // the skipped ldr r4,[sp,#4] stays, harmlessly
        }
        rd[0] = 0x4B00; rd[1] = 0x4718; *(u32 *)(rd + 2) = 0x40013511;  // ldr r3,[pc]; bx r3 -> hook_read
        wr[0] = 0x4B00; wr[1] = 0x4718; *(u32 *)(wr + 2) = 0x4001352B;  // -> hook_write
        c[0]  = 0x4C00; c[1]  = 0x4720; *(u32 *)(c + 2)  = 0x40013545;  // ldr r4,[pc]; bx r4 -> hook_cmd
    }

    // AArch64 patterns: 4-byte steps, 0xCCCCCCCC = wildcard
    u32 *m = find_word_pattern(pk11, size, entry_pat);
    if (!m) for (;;);
    m[2] = 0x1000008C;                         // adr x12, m+0x18   (return address)
    m[3] = 0x18000048;                         // ldr w8, m+0x14
    m[4] = 0xD61F0100;                         // br  x8
    m[5] = (u32)stub + stub[2];                // 0x40011C90

    u16 *s = find_thumb_pattern(pk11, size, pk11_stub_pat);
    if (!s) for (;;);
    *s = 0x4770;                               // bx lr

    m = find_word_pattern(pk11, size, pk2_a_pat);
    if (!m) for (;;);
    m[0] = 0x100000A6;                         // adr  x6, m+0x14
    m[1] = 0x18000065;                         // ldr  w5, m+0x10
    m[2] = 0xF2C00025;                         // movk x5, #1, lsl #32
    m[3] = 0xD61F00A0;                         // br   x5
    m[4] = 0xC1010000 + pk2[2];                // -> 0x1C1010018

    m = find_word_pattern(pk11, size, pk2_b_pat);
    if (!m) for (;;);
    m[0] = 0x100000AB;                         // adr  x11, m+0x14
    m[1] = 0x1800006A;                         // ldr  w10, m+0x10
    m[2] = 0xF2C0002A;                         // movk x10, #1, lsl #32
    m[3] = 0xD61F0140;                         // br   x10
    m[4] = 0xC1010000 + pk2[4];                // -> 0x1C101004C

    m = find_word_pattern(pk11, size, flag_pat);
    if (!m) for (;;);
    m[2] = 0xD2800028;                         // mov x8, #1
}
```

The patterns, as stored at `0x4000A060..0x4000A0FC` (each terminated by 0):

```c
// Thumb (NX bootloader)
rd_pat   = movs r1,#1;  str r4,[sp]; str r1,[sp,#4]; ldr r1,[r0]; movs r3,r5;
           ldr r4,[r1,#0x10]; movs r2,r6; movs r1,r7                        // 2101 9400 9101 6801 002B 690C 0032 0039
wr_pat   = same with movs r1,#0                                             // 2100 ...
cmd_pat  = push {r4}; ldr r4,[sp,#4]; stmia r0!,{r1,r2}; strb r3,[r0];
           strb r4,[r0,#1]; pop {r4}; subs r0,#8; bx lr                     // B410 9C01 C006 7003 7044 BC10 3808 4770
pk11_stub_pat = push {r4,lr}; ldr r1,[pc,#0x48]; ldr r0,[pc,#0x4C]; bl ...  // B510 4912 4813 F000 F817

// AArch64 (secure monitor)
entry_pat = ubfx x8,x3,#12,#32; cbz x8,...                                  // D34CAC68 B40001C8
pk2_a_pat = sub x5,x11,x4; mov w7,#0x10; mov x1,x9; mov x2,x10; mov x3,x9; mov x6,x8
pk2_b_pat = ldr x10,[sp,#8]; ldrb w10,[x10,#3]; ldr x11,[sp,#8]; ldrb w11,[x11,#4];
            bfi w10,w11,#8,#8; ldr x11,[sp,#8]; ldrb w11,[x11,#5];
            bfi w10,w11,#16,#8; ldr x11,[sp,#8]; ldrb w11,[x11,#6]
flag_pat  = ldrb w8,[x20]; mov w0,wzr; ubfx w8,w8,#1,#1                     // 39400288 2A1F03E0 53010508
```

None of the patterns use the wildcard, and several encode PC-relative offsets (`ldr r1,[pc,#0x48]`, `bl`), so each one matches one exact firmware build.

Every monitor trampoline puts its return address (the first instruction it didn't overwrite) in a register with `adr`: `x12`, `x6` or `x11`.

The read and write patches don't go at the start of a function. They land in the middle of the wrapper, on the code that sets up its call through `dev->ops[+0x10]`.

**NX bootloader hooks** are copied to IRAM `0x40013500`. They track `CMD6` partition switches and remap eMMC sectors through the emuNAND extent table.

In the image, BOOT0 starts at sector 0, BOOT1 at `0x2000` and the user area at `0x4000`. The extent table holds up to 64 `{sector_count, start_sector}` fragments. Both these hooks and the Loader's send each remapped request back through the same controller object, so I couldn't confirm which device the image lives on.

The image begins with four pointers: `{0x40013511 read, 0x4001352B write, 0x40013545 cmd, 0x4001363C extents}`. The read and write hooks redo the instructions the patch overwrote, then call `emunand_redirect_rw(dev, r7 = sector, r6 = count, r5 = buf, r4, is_read)` and run the wrapper's own epilogue (`pop {r1-r7}; pop {r3}; bx r3`).

The command hook does `pop {r4}` and branches to a full copy of the routine it replaced:

```c
u32 emmc_partition = 1;                                  // 0x40013638, starts as BOOT0
struct { u32 sector_count, start_sector; } extents[64];  // 0x4001363C, from 0xBFE00140

// 0x40013554
struct cmd *cmd_setup(struct cmd *c, u32 index, u32 arg, u8 b8, u8 b9) {
    if (index == 6 && (arg & 0xFFFF00FF) == 0x03B30000)  // SWITCH, write EXT_CSD[179]
        emmc_partition = (arg >> 8) & 0xFF;              // PARTITION_CONFIG value
    c->index = index;  c->arg = arg;                     // the original body
    c->b8 = b8;        c->b9 = b9;
    return c;
}

// 0x4001358C
int emunand_redirect_rw(struct sdmmc *dev, u32 sector, u32 count, u8 *buf, u32 a4, u32 is_read) {
    while (count) {
        u32 s = sector + (emmc_partition == 0 ? 0x4000       // user area
                        : emmc_partition == 1 ? 0             // BOOT0
                        : emmc_partition == 2 ? 0x2000        // BOOT1
                        :                       0xFFFF0000);  // anything else
        int i;
        for (i = 0; i < 64 && extents[i].sector_count; i++) {
            if (extents[i].sector_count > s)
                break;
            s -= extents[i].sector_count;
        }
        if (i == 64 || extents[i].sector_count == 0)
            for (;;);                                    // hook_panic, 0x40013550
        u32 left   = extents[i].sector_count - s;
        u32 target = extents[i].start_sector + s;
        if (target == 0xFFFFFFFF)
            for (;;);
        u32 n = count < left ? count : left;
        int r = dev->ops->xfer(dev, target, n, buf, a4, is_read);  // ops +0x10, as the wrapper did
        if (r)
            return r;
        buf += n * 512;  sector += n;  count -= n;
    }
    return 0;
}
```

A request that spans extents is split at each fragment boundary. A sector past the end of the table, or a partition value other than 0, 1 or 2, spins forever.

### package2 patcher (`0xBFD00000`, secure monitor)

The patcher is two AArch64 images.

**The stub** runs from IRAM and adds 2 MiB block entries to the monitor's L2 table, once:

| VA | Maps to |
|---|---|
| `0x1C1000000`, `0x1C1200000` | IRAM |
| `0x1C1400000` | PA `0xBFE00000` (SX region) |
| `0x1C2000000` | MMIO `0x70000000` |
| `0x1C2200000` | MMIO `0x60000000` |

The stub hooks the monitor's page-mapping routine. Its displaced instructions (`ubfx x10,x1,#12,#9; add x10,x0,x10,lsl#3`) show `x0` is the L3 table being filled.

The stub treats the page before it as the L2 table that covers VA `0x1C0000000`–`0x1FFFFFFFF`:

```c
// 0x40011DA0, called from the trampoline target 0x40011C90 with the monitor's x0
void secmon_map_sx_regions(u64 x0) {
    if (secmon_map_done == 1)     // 0x40011E00, initially 0xFFFFFFFF
        return;
    u64 *l2 = (u64 *)(u32)(x0 - 0x1000);
    l2[8]  = 0x0000000040000701;  // 0x1C1000000 -> IRAM       AttrIndx 0, secure
    l2[9]  = 0x0000000040000701;  // 0x1C1200000 -> IRAM again
    l2[10] = 0x00000000BFE00721;  // 0x1C1400000 -> SX region  AttrIndx 0, NS
    l2[16] = 0x0040000070000725;  // 0x1C2000000 -> 0x70000000 AttrIndx 1, NS, XN
    l2[17] = 0x0040000060000725;  // 0x1C2200000 -> 0x60000000 AttrIndx 1, NS, XN
    secmon_map_done = 1;
}
```

**The main image** is linked at `0x1C1010000`. Its first entry (`0x1C1010018`) replaces a call in the monitor's package2 loader: it calls the displaced routine (`x6`), which decrypts the section, then patches the decrypted section.

Below, "licensed" means the first 256 bytes of the SX region are not all the same value.

In the kernel section (`0x90000000`):

- If licensed, it SHA-256s the kernel, looks the hash up in a table of 7 known kernels and applies that kernel's two patches in the padding after the kernel code.
- It hooks the kernel's early init, at its `msr sctlr_el1` (5.x) or at the per-core CPUACTLR/CPUECTLR setup (older kernels), to jump to kernel payload 2 at its physical address.
- It hooks one kernel routine, found by its prologue, to jump to kernel payload 1 at `0xFFFFFFFFC0001410`.
- It makes two small fixed patches, `mov x1,#0x10000000` (KASLR range) and `mov w9,#0` (a debug flag), described below.

The handler's kernel branch:

```c
// 0x1C1010240
void on_package2_section(u64 dst, u64 size) {
    struct sx_ctx ctx;
    sx_region_parse(&ctx);                        // 0x1C1010160: payload headers, KIP list
    struct sx_region *r = (void *)0x1C1400000;    // PA 0xBFE00000
    bool licensed = memcmp(r->license, r->license + 1, 255) != 0;
    u32 *k = (u32 *)0x90000000;

    if (dst == 0x90000000) {                      // kernel
        r->kernel_patched = licensed ? apply_kernel_patches(k, size) : 0;

        u32 *p = find_words(k, size, pat_sctlr);  // dsb; isb; x0 = 0x34D5D925; msr sctlr_el1, x0
        if (p) {                                  // 5.x kernels
            p[0] = 0x1000008B;                    // adr x11, p+0x10
            p[1] = 0x18000049;                    // ldr w9, p+0xC
            p[2] = 0xD61F0120;                    // br  x9
            p[3] = 0xBFE00000 + ctx.p2_off + ctx.p2->entry_new;   // 0xBFE05328
            u32 *q = match_at(k, size, offs_x1 /* 8 x 0x1A4 */, 8, 0xD2800001 /* mov x1,#0 */);
            if (!q) for (;;);
            q[0] = 0xD2800001; q[1] = 0xF2A20001; // mov x1, #0x10000000
            q[2] = 0xF2C00001; q[3] = 0xF2E00001;
        } else {                                  // older: CPUACTLR/CPUECTLR setup
            p = find_words(k, size, pat_old_init);  // cmp w9,#1; b.ne; mov x8,...; ...; movk x9,#0x1B,lsl#32
            if (!p) for (;;);
            // same 4 words at p+4, to 0xBFE00000 + ctx.p2_off + ctx.p2->entry_old (0xBFE0521C)
        }

        p = find_words(k, size, pat_prologue);    // stp x26,x25,[sp,#-0x50]! ... add x29,sp,#0x40; mov x19,x0
        if (!p) for (;;);
        p[0] = 0x100000C9;                        // adr x9, p+0x18   (resume point)
        p[1] = ldr_x8_literal;                    // literal 8-aligned, at p+0xC or p+0x10
        p[2] = 0xD61F0100;                        // br  x8
        literal = 0xFFFFFFFFC0000000 + ctx.p1_off + ctx.p1->entry;   // 0xFFFFFFFFC0001410

        u32 *s;                                   // all expect 0xF94003E8 "ldr x8,[sp]"
        if      ((s = match_at(k, size, offs_a, 13, 0xF94003E8))) s += 13;  // 3.0.2 0x48414, 4.x 0x4EBFC
        else if ((s = match_at(k, size, offs_b, 4,  0xF94003E8))) s += 7;   // 5.x 0x5513C
        else if ((s = match_at(k, size, offs_c, 4,  0xF94003E8))) s += 9;   // 0x57548
        else for (;;);
        *s = 0x52800009;                          // mov w9,#1 -> mov w9,#0
    }
    else if (dst == 0x94080000) { /* INI1, below */ }
}

// 0x1C10107C0
int apply_kernel_patches(u8 *k, u64 size) {
    struct kernel_entry *e = kernel_lookup_by_sha256(k, size);  // 7 entries at 0x1C10118A0
    if (!e) return 0;
    u64 cave = e->cave_offset;                    // padding after the kernel code
    u64 left = align_up(cave, 0x1000) - cave;
    for (u32 n = 0; n < e->patch_count; n++) {
        struct kernel_patch *p = &e->patches[n];
        u64 need = 4 * p->insn_count + (p->return_offset ? 4 : 0);
        u8 *m = bmh_search(k, size, p->pattern, p->pattern_len);
        if (left < need || !m) for (;;);
        u32 *hook = (u32 *)(m + p->hook_offset);
        *hook = B(hook, k + cave);
        memcpy(k + cave, p->insns, 4 * p->insn_count);
        if (p->return_offset)
            *(u32 *)(k + cave + 4 * p->insn_count) = B(k + cave + 4 * p->insn_count,
                                                       (u8 *)hook + p->return_offset);
        cave += need;
        left -= need;
    }
    return 1;
}
```

The kernel table and all 14 patches are byte-for-byte the "Send/Receive Message Process ID" patches from Atmosphère's fusée ([`kernel_patches.c`](https://github.com/Atmosphere-NX/Atmosphere/blob/0.7.5/fusee/fusee-secondary/src/kernel_patches.c)), with the same hashes, cave offsets, patterns and instructions. The kernels are 1.0.0, 2.0.0, 3.0.0, 3.0.2, 4.x, 5.x and 6.0.0.

Rather than touching handle translation, the patches change the process ID that IPC writes into the message:

```c
// cave code at kernel+0x4797C (1.0.0, send side); i = word index of the PID slot
u64 req = *(u64 *)&src_msg[i];                                 // what the sender put in the PID slot
u64 pid = (req >> 48) == 0xFFFE ? req & 0xFFFFFFFFFFFF          // sender-chosen PID
                                : client_process->process_id;  // [x10, #0x250]
*(u64 *)&dst_msg[i] = pid;
```

I checked both fixed patches against the real 3.0.2, 4.1.0 and 5.1.0 kernels (their SHA-256s match table entries 3, 4 and 5):

- `mov x1,#0x10000000` is only made when the `msr sctlr_el1` pattern matches (5.x). At kernel `+0x1A4`, x1 is the KASLR range: the kernel takes 8 random bytes from the monitor (`smc 0xC3000005`) and picks a 2 MiB-aligned slide in `0x7FFFE00000 − (kernel size + 4 MiB)`. The base is `0xFFFFFF8000060000`. The patch narrows the range to 256 MiB, so the kernel image can't land in the top 1 GiB at `0xFFFFFFFFC0000000`, which payload 2 takes over.
- `mov w9,#0` lands on a `mov w9,#1` right after the kernel calls `smc GetConfig` (`0xC3000004`) with item 11 (`IsDebugMode`). The kernel stores two bytes: "debug mode" = result != 0, then, only if it's set, a second flag = 1. On 3.0.2 that second byte only gates the kernel's variadic log routine (`0x4A14`) and its helpers, so the patch keeps debug mode and turns off kernel debug logging.

In the INI1 section (`0x94080000`):

- It replaces the Loader KIP (title `0100000000000001`) with the SX Loader and the sm KIP (title `0100000000000004`) with the SX sm, whether or not the console is licensed.
- It appends fs_mitm only if the console is licensed and the kernel is one of the 7 known ones.

```c
// 0x1C1010240, continued
} else if (dst == 0x94080000) {                   // INI1
    struct ini1 *ini = (void *)0x94080000;        // { "INI1", u32 size, u32 kip_count, u32 pad }
    if (memcmp(ini->magic, "INI1", 4)) for (;;);
    u8 *kip = (u8 *)ini + 0x10;
    for (u32 i = 0; i < ini->kip_count; i++) {
        if (memcmp(kip, "KIP1", 4)) for (;;);
        u32 old = 0x100 + sum(kip->sections[0..5].compressed_size);
        u8 *next = kip + old;
        struct sx_kip *repl = kip->title_id == 0x0100000000000001 ? &ctx.kips[0]  // SX Loader
                            : kip->title_id == 0x0100000000000004 ? &ctx.kips[1]  // SX sm
                            : NULL;
        if (repl && repl->size) {
            memmove(kip + repl->size, next, (u8 *)ini + ini->size - next);
            memcpy(kip, repl->data, repl->size);
            next = kip + repl->size;
            ini->size += repl->size - old;
        }
        kip = next;
    }
    if (r->kernel_patched && ctx.kips[2].size && licensed) {   // fs_mitm, KIP "y so salty"
        memcpy(kip, ctx.kips[2].data, ctx.kips[2].size);      // after the last KIP
        ini->size += ctx.kips[2].size;
        ini->kip_count++;
    }
}
```

The fs_mitm condition likely follows from the kernel patch. fs_mitm is Atmosphère's, and its MITM relies on the sm forwarding the real client's PID through the `0xFFFE` slot, which only works on a patched kernel.

### SX region and kernel payloads (`0xBFE00000`)

The region holds the license, the configuration page, per-core paging state and both kernel payloads:

```c
// PA 0xBFE00000; monitor VA 0x1C1400000; kernel VA 0xFFFFFFFFC0000000 (RX) / 0xFFFFFFFFC0200000 (RW)
struct sx_region {
    u8  license[0x100];       // +0x0000  zero in boot.dat, filled in before Horizon starts
    u8  value_a[0x20];        // +0x0100  SX Pro value
    u8  value_b[0x20];        // +0x0120
    u8  config[0x1000];       // +0x0140  emuNAND extents first
    u64 ttbr0[4];             // +0x1140  per core, written by payload 2
    u64 ttbr1[4];             // +0x1160
    u64 t1sz;                 // +0x1180  TCR_EL1.T1SZ
    u64 dram_va;              // +0x1188  kernel VA of PA 0x80000000
    u64 l2_table_pa;          // +0x1190  = &l2_table
    u32 monitor_byte;         // +0x1198  *(u8 *)(x0 + 0x5C) at the monitor's second hook (0x1C101004C)
    u32 kernel_patched;       // +0x119C  apply_kernel_patches() result
    u8  _pad[0x260];
    struct { u64 size, entry; } p1;                 // +0x1400  { 0xC40, 0x10 }
    u8  p1_code[0xC30];                             // +0x1410  payload 1
    struct { u64 size, entry_old, entry_new; } p2;  // +0x2040  { 0x3840, 0x31DC, 0x32E8 }
    u8  _p2_pad[0xFA8];
    u64 l2_table[512];        // +0x3000
    u8  spare[0x1000];        // +0x4000  zeroed by payload 2, otherwise unused
    u8  p2_code[0x880];       // +0x5000  payload 2
    // +0x5880: KIPs, each { u64 size; u64 count /* 3 */; u8 kip1[size]; }, 16-byte aligned:
    //   +0x5880 Loader (0x42904), +0x481A0 sm (0xA2A0), +0x52450 fs_mitm (0x13368)
};
```

**Payload 2** runs on every core before the MMU is enabled. It adds an L2 table at the top of the kernel's address space that maps the SX region twice, read/execute at `0xFFFFFFFFC0000000` and read/write at `0xFFFFFFFFC0200000`, plus three MMIO blocks.

The early-init hook enters at `0xBFE05328` (5.x). It replays the displaced `dsb; isb; x0 = 0x34D5D925` and returns to the kernel's `msr sctlr_el1`. On older kernels it enters at `0xBFE0521C`, replays `dsb; mov x9,#0x4000000040; isb; movk x9,#0x1B,lsl#32` and returns to the `msr CPUECTLR_EL1`. Both stubs save all registers around:

```c
// 0xBFE05000, MMU off: physical addresses
void early_init(void) {
    struct sx_region *r = (void *)0xBFE00000;
    u64 core  = mpidr_el1 & 0xFF;
    u64 *top  = (u64 *)ttbr1_el1;                 // kernel's top-level table
    u32 t1sz  = (tcr_el1 >> 16) & 0x3F;

    r->ttbr0[core]  = ttbr0_el1;
    r->ttbr1[core]  = (u64)top;
    r->t1sz         = t1sz;
    r->dram_va      = 0;
    r->l2_table_pa  = (u64)r->l2_table;           // 0xBFE03000

    if (core == 0) {
        memset(r->l2_table, 0, 0x1000);
        memset(r->spare, 0, 0x1000);
        r->l2_table[0]   = 0x00000000BFE007C9;    // 0xFFFFFFFFC0000000: region, RO EL0+EL1, executable
        r->l2_table[1]   = 0x00600000BFE00749;    // 0xFFFFFFFFC0200000: region, RW EL0+EL1, UXN|PXN
        r->l2_table[504] = 0x0060000070000645;    // 0xFFFFFFFFFF000000: 0x70000000, AttrIndx 1, RW EL0+EL1
        r->l2_table[505] = 0x0060000060000645;    // 0xFFFFFFFFFF200000: 0x60000000
        r->l2_table[506] = 0x0060000054200645;    // 0xFFFFFFFFFF400000: 0x54200000
    }

    switch (t1sz) {                               // last top-level entry = VA 0xFFFFFFFFC0000000
    case 0x19:                                    // 39-bit
        top[511] = (u64)r->l2_table | 3;
        for (int i = 0; i < 4; i++)               // 4 GiB of DRAM, EL1 RW, XN
            top[256 + i] = 0x0060000000000709 | (0x80000000 + ((u64)i << 30));
        r->dram_va = 0xFFFFFFC000000000;
        break;
    case 0x1C: top[63] = (u64)r->l2_table | 3;    // 36-bit
               r->dram_va = find_1g_block(top, 64, 0x80000000, 0xFFFFFFF000000000); break;
    case 0x1F: top[7]  = (u64)r->l2_table | 3;    // 33-bit
               r->dram_va = find_1g_block(top, 8,  0x80000000, 0xFFFFFFFE00000000); break;
    default:   for (;;);
    }   // find_1g_block scans down from the top; no match, or VA 0: hang

    udelay(core * 100000);                        // TIMERUS_CNTR_1US 0x60005010
}
```

The RW alias of the region and the three MMIO blocks are AP=01, so they are reachable from EL0, not just from the kernel. The Loader's game-card code depends on this: it reads the card-detect GPIO from user mode at `0xFFFFFFFFFF20D400` (PA `0x6000D400`).

**Payload 1** runs once for each KIP as the kernel creates the initial processes. It calls the kernel's routine first, so the KIP is already loaded when the hook runs:

```c
// 0xFFFFFFFFC0001410
u64 payload1_entry(void *reader, u8 *image /* x1 */, ...) {
    payload1_nop();                               // 0xFFFFFFFFC0001640: ret
    u64 ret = original(reader, image, ...);       // displaced 6-insn prologue, then br x9 (= routine + 0x18)
    on_kip_loaded(reader, image);
    return ret;
}
```

- **FS** (title `…0000`), licensed consoles only, gets seven patches, found by per-build offset or by pattern:
  - three trampolines into the Loader image: `0xFFFFFFFFD0000048` (the sdmmc hook), `…4C` (FS entry hook) and `…50` (game-card "inserted" check);
  - one function forced to return 1, one `nop` and one immediate changed to 7;
  - one function replaced with "fill the buffer (x1, length x2) with `0x11` and return 0." This produces the fixed "random" value that game-card emulation depends on.
- **Title `…0005`** gets one trampoline to `0xFFFFFFFFD0000054`.
- **SX Loader** (title `…0001`): payload 1 copies the license, the two 32-byte values and the configuration page into the Loader. It then builds page tables inside the Loader's image and installs them in every core's `TTBR1`, so the Loader image is mapped at `0xFFFFFFFFD0000000` in every address space and is accessible from EL0 (text RX, rodata R, data/bss RW).

```c
// 0xFFFFFFFFC0001644
void on_kip_loaded(struct kip1_header **pkip, u8 *image) {
    struct kip1_header *kip = *pkip;
    struct sx_region *r = (void *)0xFFFFFFFFC0200000;            // RW alias
    // ... if r->monitor_byte > 8 and r->ttbr1[1..3] are missing, recover them from kernel data

    switch (kip->title_id) {
    case 0x0100000000000000: {                                   // FS
        if (memcmp(r->license, r->license + 1, 255) == 0) break;  // unlicensed: FS untouched
        u32 *t = (u32 *)(image + kip->sections[0].offset);
        u64 n = fs_text_size = kip->sections[0].size;
        u32 *p;

        p = find_words(t, n, crt0_bss_clear);    // ldr w2,[x30]; sxtw x2,w2; add x2,x2,x30; sub x2,x2,x0; mov w1,#0
        if (!p) for (;;);
        ldr_br(p, 0xFFFFFFFFD000004C);           // ldr x2,.+8; br x2 -> fs_start_hook

        p = match_at(t, n, fs_offsets_b, 21, 0xF81C0FF7);        // str x23,[sp,#-0x40]!
        if (!p) for (;;);
        adr_ldr_br(p, 0xFFFFFFFFD0000048);       // sdmmc command routine -> sdmmc_hook

        p = match_at(t, n, fs_offsets_c, 13, 0xA9BA6FFC);
        if (!p) p = match_at(t, n, fs_offsets_d, 8, 0xA9BA6FFC);
        if (!p) for (;;);
        p[0] = 0xD2800020; p[1] = 0xD65F03C0;   // mov x0,#1; ret   (RSA-PSS verify)

        if ((p = match_at(t, n, fs_offsets_e, 21, 0xAA1703E6)))
            p[8] = 0xD503201F;                   // nop (optional)
        if ((p = match_at(t, n, fs_offsets_f, 9, 0xAA1303E0)))
            p[4] = (p[4] & 0xFFC003FF) | (7 << 10);   // cmp x22,#6 -> #7 (optional)

        p = match_at(t, n, fs_offsets_rng, 21, 0xA9BF7BFD);
        if (!p) for (;;);
        memcpy(p, fill_0x11, 9 * 4);             // below

        p = match_at(t, n, fs_offsets_g, 21, 0xA9BF7BFD);
        if (!p) for (;;);
        u64 callee = (u8 *)&p[3] + 4 * sext26(p[3]) - (u8 *)t;   // target of its bl
        // ldr x9, =callee; ldr x8, =0xFFFFFFFFD0000050; br x8    -> fs_is_gamecard_inserted
        break;
    }
    case 0x0100000000000005: {                   // boot; not license-gated
        u32 *p = find_words(image + kip->sections[0].offset, kip->sections[0].size, crt0_bss_clear);
        if (!p) for (;;);
        ldr_br(p, 0xFFFFFFFFD0000054);
        break;
    }
    case 0x0100000000000001:                     // SX Loader, below
        map_loader(kip, image);
        break;
    }
}

// the RNG function after the patch (x1 = buf, x2 = size)
u64 fill_0x11(u64 _, u8 *buf, u64 size) {
    for (u64 i = 0; i < size; i++)
        buf[i] = 0x11;
    return 0;
}
```

The SX Loader begins with a table of `u64` offsets into its own image. Payload 1 fills the slots, then maps the image:

```c
// on_kip_loaded (0xFFFFFFFFC0001644), case 0100000000000001
void map_loader(struct kip1_header *kip, u8 *image) {
    struct sx_region *r = (void *)0xFFFFFFFFC0200000;
    u64 *h  = (u64 *)image;
    u64 *l2 = (u64 *)(image + h[4]);
    u8  *l3 = image + h[5];
    u64 l2_pa = virt_to_phys(l2) & 0xFFFFFFFFF000;          // at s1e1r; mrs par_el1

    *(u64 *)(image + h[2]) = fs_text_size;
    memcpy(image + h[3], r->license, 0x100);
    memcpy(image + h[6], r->value_a, 0x20);
    memcpy(image + h[7], r->value_b, 0x20);
    memcpy(image + h[8], r->config, 0x1000);
    if (l2_pa - 0x80000000 > 0x3FFFFFFF) for (;;);

    memcpy(l2, (u8 *)r->dram_va + r->l2_table_pa - 0x80000000, 0x1000);   // copy payload 2's table
    u64 end = 0;
    for (int s = 0; s < 4; s++) {                // text, rodata, data, bss
        u64 attr = s == 0 ? 0x00000000000007CB   // RO EL0+EL1, executable
                 : s == 1 ? 0x00600000000007CB   // RO EL0+EL1, UXN|PXN
                 :          0x006000000000074B;  // RW EL0+EL1, UXN|PXN
        for (u64 o = 0; o < kip->sections[s].size; o += 0x1000) {
            u64 off = kip->sections[s].offset + o;
            if ((off >> 21) > 3) for (;;);       // 4 L3 tables, 8 MiB
            ((u64 *)(l3 + (off >> 21) * 0x1000))[(off >> 12) & 0x1FF] =
                attr | (virt_to_phys(image + off) & 0xFFFFFFFFF000);
            end = off + 0x1000;
        }
    }
    for (u32 i = 0; i < (end + 0x1FFFFF) >> 21; i++) {
        u64 pa = virt_to_phys(l3 + i * 0x1000) & 0xFFFFFFFFF000;
        if (pa - 0x80000000 > 0x3FFFFFFF) for (;;);
        l2[0x80 + i] = pa | 3;                   // 0xFFFFFFFFD0000000 + i * 2 MiB
    }
    for (int c = 0; c < 4; c++) {                // every core's kernel top-level table
        if (r->ttbr1[c] - 0x80000000 > 0x3FFFFFFF) for (;;);
        u64 *top = (u64 *)(r->dram_va + (r->ttbr1[c] & 0x3FFFFFFF));
        top[r->t1sz == 0x19 ? 511 : r->t1sz == 0x1C ? 63 : 7] = l2_pa | 3;  // other T1SZ: hang
    }
}
```

The Loader's L2 table replaces payload 2's in each core's top-level entry, but starts as a copy of it, so the region aliases and MMIO blocks stay mapped.

## Loader KIP

All three SX KIPs are linked at `0xFFFFFFFFD0000000` and relocate themselves. The Loader has three roles.

### Shared hook code

Because the Loader is mapped into every address space, the FS patches branch straight into it, and the hooks run inside the calling process. The main hook, `sdmmc_hook` (`+0xF754`), sees every sdmmc command FS issues and handles it based on the controller:

- **Game-card slot:** while the card-detect GPIO says the slot is empty, the game-card emulation answers the command and it never reaches the hardware. A physical card gets the real hardware.
- **eMMC:** partition switches and block reads/writes are remapped through the emuNAND extents when emuNAND is enabled.
- **Anything else:** passed through to the original routine. The first SD read is also used to mount the KIP's own FAT/exFAT driver on FS's DMA buffer.

FS's patched sdmmc routine jumps to `+0x48`, which saves every register and calls the hook. `original` is a stub that replays the six displaced instructions (`str x23,[sp,#-0x40]!` …) and branches back into FS:

```c
// 0xFFFFFFFFD000F754
u64 sdmmc_hook(sdmmc_port *port, sdmmc_cmd *cmd, sdmmc_data *data, u32 *out,
               sdmmc_fn original)              // original = 0xFFFFFFFFD000020C
{
    u64 ctrl = port->regs & 0xFFF;             // port+8: SDHCI register base
    u64 rc = 0;

    sdmmc_hook_first_sd_read(ctrl, port, cmd, data);  // every port, acts once

    if (ctrl == 0x600) {                       // SDMMC4, eMMC
        if (g_emunand_extent_count != 0        // 0xFFFFFFFFD0067468
         && emunand_redirect(&rc, port, cmd, data, out, original))
            return rc;
    } else if (ctrl == 0x200) {                // SDMMC2, game-card slot
        if (!gamecard_real_card_present()) {   // GPIO pad 0x93 high = slot empty
            guest_state g;
            void *args[4] = { port, cmd, data, out };
            guest_state_init(&g, 0);
            g.a0 = (u32)(u64)args;  g.a1 = (u64)args >> 32;
            g.a2 = 1;                          // selector 1: Lotus3 emulation
            guest_run(&g);                     // guest writes cmd/out itself
            return rc;                         // still 0 on this path
        }
    }
    return original(port, cmd, data, out);     // SD, SDMMC3, physical card, emuNAND off
}

// 0xFFFFFFFFD000BEB0
void sdmmc_hook_first_sd_read(u64 ctrl, sdmmc_port *port, sdmmc_cmd *cmd, sdmmc_data *data) {
    if (!g_sd_seen && ctrl == 0x000 && cmd->index == 18) {  // first CMD18 on SDMMC1
        g_sd_seen = 1;                                       // 0xFFFFFFFFD0067160
        sd_set_bounce_buffer(data->buf, data->block_count);  // FS's own DMA buffer
        if (fat_mount() == 0)
            g_sd_is_exfat = (fat_get_type() == 1);           // 0xFFFFFFFFD006715C, tx 137
    }
}
```

The emuNAND redirect only handles the partition switch and the four block read/write commands. Everything else goes to the original:

```c
// 0xFFFFFFFFD000F8E0
bool emunand_redirect(u64 *rc, sdmmc_port *port, sdmmc_cmd *cmd, sdmmc_data *data,
                      u32 *out, sdmmc_fn original)
{
    *rc = 0;
    if (cmd->index == 6) {                               // SWITCH
        if ((cmd->arg & 0xFFFF00FF) != 0x03B30000)       // not EXT_CSD[179] PARTITION_CONFIG
            return false;
        g_emunand_partition = (cmd->arg >> 8) & 0xFF;    // 0xFFFFFFFFD006746C
        cmd->arg = 0x03B30000;                           // hardware stays on the user area
        *rc = original(port, cmd, data, out);
        return true;
    }
    if (cmd->index != 17 && cmd->index != 18 && cmd->index != 24 && cmd->index != 25)
        return false;

    bool is_read = cmd->index <= 18;
    u32  count   = (cmd->index == 17 || cmd->index == 24) ? 1 : data->block_count;  // data+0x10
    u32  left    = count, sector = cmd->arg;
    u8  *buf     = data->buf;

    while (left) {
        u32 img = sector + (g_emunand_partition == 0 ? 0x4000       // user area
                          : g_emunand_partition == 1 ? 0            // BOOT0
                          : g_emunand_partition == 2 ? 0x2000       // BOOT1
                          :                            0xFFFF0000);
        struct { u32 count, start; } *e = config_page;  // 0xFFFFFFFFD00624B0, up to 512
        u32 i;
        for (i = 0; i < g_emunand_extent_count && e->count <= img; i++, e++)
            img -= e->count;
        if (i == g_emunand_extent_count || e->start + img == 0xFFFFFFFF) {  // not in the image
            if (is_read) {
                *rc = original(port, cmd, data, out);
                memset(buf, 0, left * 512);
            } else {
                *rc = 0x666;
            }
            return true;
        }
        u32 n = min(left, e->count - img);
        data->buf = buf;  data->block_count = n;  cmd->arg = e->start + img;
        *rc = original(port, cmd, data, out);
        if (*rc) return true;
        left -= n;  buf += n * 512;  sector += n;
    }
    *out = count;
    return true;
}
```

`g_emunand_extent_count` (labelled `g_emunand_enabled`) is the number of non-zero `{count, start}` pairs in the configuration page, counted by `fs_start_hook` (`0xFFFFFFFFD000F898`). Each remapped piece goes back to FS's routine on the same controller object, so the redirect never leaves the eMMC controller. Sectors outside the image read as zeros; writes to them fail with `0x666`.

### The `tx` service

The Loader registers an IPC service named `"tx"` (`0xFFFFFFFFD0000EE8`), which ROMMENU uses:

| Cmd | Function |
|---|---|
| 123 / 124 | Mount an XCI by path (needs a non-blank license, no slot card) / poll the mount status (256 = done) |
| 125 / 126 / 127 | Read the license / get the license status / check a supplied license |
| 128 / 129 | Get the 64-byte fingerprint / check whether the SX Pro value is present |
| 130 / 131 / 132 | Set / get the FTP server state / get the FTP address (`<ip>:5000`) |
| 133 | Register an installed title with ns (`ns:am` PushApplicationRecord) |
| 134 / 135 | Set / get stealth mode |
| 136 | Check whether emuNAND is enabled |
| 137 | Check whether the SD card is exFAT |

Status codes: `0` OK, `0xA08` error (also "false" for 131/135/136), `0x888` no license, `0x666` invalid license, `0xF601` unknown command or malformed request.

Every case in the dispatcher first checks the request's buffer and raw-data layout and returns `0xF601` if it doesn't match:

```c
// 0xFFFFFFFFD0001D70
u32 tx_dispatch(u32 cmd_id, ipc_request *r) {
    switch (cmd_id) {
    case 123: return tx123_mount_xci(r->in_buf, r->in_size);       // UTF-16 path
    case 124: r->out_u32 = gc_mount_status; return 0;              // 0xFFFFFFFFD06C1818
    case 125: if (r->out_size != 256) return 0xA08;
              memcpy(r->out_buf, license, 256); return 0;          // 0xFFFFFFFFD0062370
    case 126: return license_status(license);
    case 127: return r->in_size == 256 ? license_status(r->in_buf) : 0xA08;
    case 128: if (r->out_size != 64 || read_emmc_cid() != 0) return 0xA08;
              sha256(g_emmc_cid, r->out_buf);                      // 16-byte CID
              memcpy(r->out_buf + 32, sxpro_value, 32); return 0;  // 0xFFFFFFFFD0062470
    case 129: return is_all_zero(sxpro_value, 32) ? 0xA08 : 0;
    case 130: return ftp_set_enabled(r->in_u64);  // thread: stack 0x4000, prio 0x20, core 1
    case 131: return g_ftp_enabled ? 0 : 0xA08;
    case 132: if (r->out_size != 256) return 0xA08;
              ip = gethostid_str();               // "" on failure
              if (strcmp(ip, "1.0.0.127") == 0) strcpy(r->out_buf, "");
              else sprintf(r->out_buf, "%s:%d", ip, 5000);
              return 0;
    case 133: return ns_push_application_record(r->in_u64[0..4]);
    case 134: g_stealth_mode = r->in_u32; return 0;                // 0xFFFFFFFFD0067158
    case 135: return g_stealth_mode ? 0 : 0xA08;
    case 136: return g_emunand_extent_count ? 0 : 0xA08;
    case 137: r->out_u64 = g_sd_is_exfat; return 0;                // set by the first SD CMD18
    default:  return 0xF601;
    }
}

// 0xFFFFFFFFD0001508  (tx 133)
u32 ns_push_application_record(u64 id, u8 meta_type, u32 version, u64 app_id, u8 storage) {
    struct { u64 id; u32 version; u8 type, install_type; u8 _p[2];
             u8 storage_id; u8 _p2[7]; } rec = { id, version, meta_type, 0, {}, storage };
    // "ns:am", or "ns:am2" + cmd 7996 (GetApplicationManagerInterface) on 3.0.0+
    ns_init();
    return ns_am_cmd(16, /*last_event*/ 1, app_id, &rec, 24);  // PushApplicationRecord
}
```

`tx` 123 and the license check behind 126/127:

```c
// 0xFFFFFFFFD000118C
u32 tx123_mount_xci(const u16 *path, u64 size) {
    if (memcmp(license, license + 1, 255) == 0)   // all 256 bytes equal
        return 0xA08;
    if (gamecard_set_image_path(path, size) != 0) // physical card in the slot
        return 0xA08;
    return 0;
}

// 0xFFFFFFFFD001116C
int gamecard_set_image_path(const u16 *path, u32 size) {
    if (gamecard_real_card_present()) return -1;
    if (size >= 0x200) size = 0x200;
    memset(gc_image_path, 0, 512);                // 0xFFFFFFFFD06C181C
    memcpy(gc_image_path, path, size);
    gc_mount_status = 0;                          // tx 124: pending
    gc_image_path[255] = 0;                       // terminator at 0xFFFFFFFFD06C1A1A
    flush(&gc_state, 524);                        // 0xFFFFFFFFD001FCF0
    gc_image_state.pending = 1;
    flush(&gc_state, 524);
    gc_reinsert_countdown = 10;                   // 10 x 50 ms
    gc_pulse_card_detect();                       // FS sees a removal
    return 0;
}

// 0xFFFFFFFFD0001064  (tx 126 on the stored license, tx 127 on the caller's)
u32 license_status(const u8 lic[256]) {
    int zeros = count_bytes(lic, 256, 0x00);
    if (read_emmc_cid() != 0)  return 0xA08;      // fsp-srv device operator → 0xFFFFFFFFD006C03C
    if (zeros == 256)          return 0x888;
    if (license_rsa_verify(lic, g_emmc_cid) != 0) return 0x666;
    return 0;
}

// 0xFFFFFFFFD00143D0
int license_rsa_verify(const u8 lic[256], const u8 cid[16]) {
    u8 m[256], h[32];
    memcpy(m, lic, 256);
    if (!rsa_modexp(m, 256, license_modulus /* 0xFFFFFFFFD00572F4 */, 256,
                    license_exponent /* 01 00 01 */, 3))
        memset(m, 0, 256);
    sha256(cid, h);
    if (m[0] == 0 && m[1] == 1 && all_equal(&m[2], 0xFF, 221) && m[223] == 0
     && memcmp(&m[224], h, 32) == 0)
        return 0;
    return -1;
}
```

The license is a PKCS#1 v1.5 type-1 block around a bare SHA-256 of the eMMC CID, with no DigestInfo. Mounting an XCI doesn't run this check: `tx` 123 only rejects a license whose 256 bytes are all equal.

### Process loading

The process-loading half is Atmosphère's Loader of the time with paths renamed to `sxos/` and a second, in-memory source, `embeddedfs:`. It serves `ldr:pm`, `ldr:shel` and `ldr:dmnt`, plus `ldr:ro` below 3.0.0.

The Loader references `sdmc:/sxos/titles/<id>/exefs…`, `sdmc:/sxos/exefs_patches` and title `010000000000100D` (Album). `sdmc:/hbmenu.nro`, `embeddedfs:/menu` and `hb:ldr` are strings inside two programs embedded in the Loader, not in the Loader's own code.

Below, "license present" means the stored license isn't 256 equal bytes, the same test `tx` 123 uses:

```c
// 0xFFFFFFFFD0005E28  mount the ExeFS as "code:"
int mount_code(u64 tid, u8 storage) {
    if (!g_sd_ready) try_mount_sd();    // 0x...0021, 0x...000A, 0x...001A launched;
                                        // pcv, gpio, pinmux, psc:c registered
    if (kernel_above_200() && g_sd_ready
     && mount_nsp_as_code("@Sdcard:/sxos/titles/%016lx/exefs.nsp", tid) == 0)
        return 0;
    return mount_content_as_code(lr_resolve(tid, storage));
}

// 0xFFFFFFFFD0008174
FILE *open_npdm(u64 tid) {
    if (tid == 0x010000000000100D
     && (f = fopen("embeddedfs:/titles/%016lx/exefs/main.npdm")))  return f;
    if (license_present()
     && (f = fopen("sdmc:/sxos/titles/%016lx/exefs/main.npdm")))   return f;
    return fopen("code:/main.npdm");
}

// 0xFFFFFFFFD0008D90  name = rtld, main, subsdk0..9, sdk
FILE *open_nso(int idx, u64 tid) {
    if (tid == 0x010000000000100D) {
        if ((f = fopen("embeddedfs:/titles/%016lx/exefs/%s")))       return f;
        if (exists("embeddedfs:/titles/%016lx/exefs/%s.stub"))       return NULL;
    }
    if (!license_present())                                          return fopen("code:/%s");
    if ((f = fopen("sdmc:/sxos/titles/%016lx/exefs/%s")))            return f;
    if (exists("sdmc:/sxos/titles/%016lx/exefs/%s.stub"))            return NULL;
    return fopen("code:/%s");
}

// 0xFFFFFFFFD0009360  per present NSO
load_segments(map, f);                         // text, rodata, data; LZ4 + hash checks
guest_run_process_patch(tid, idx, map, size);  // guest selector 2 (es / ssl / 0012)
zero_bss_and_gaps(map);
if (license_present())
    apply_exefs_patches(&nso_header[idx], map, size);
set_permissions(map, 5 /*r-x*/, 1 /*r--*/, 3 /*rw-*/);

// 0xFFFFFFFFD0007D58
for (dir in "sdmc:/sxos/exefs_patches/*")
    for (file in dir)                  // "<hex build id>.ips", 5..68 chars, even length
        if (memcmp(nso_header + 0x40, hex_decode(file), 32) == 0)  // NSO module id
            switch (read_magic(file, 5)) {
            case "PATCH": apply_ips(map, size, 0, file); break;
            case "IPS32": apply_ips(map, size, 1, file); break;
            }
```

`embeddedfs` only serves Album's (`010000000000100D`, NPDM name `photoViewer`) files from blobs inside the Loader. The variant depends on the buttons held, sampled every 50 ms from HID shared memory:

```c
// 0xFFFFFFFFD0011BBC  (sx_worker_thread loop)
g_buttons = hid_latest_buttons(0xAE08)     // controller 0, default layout
          | hid_latest_buttons(0x32E08);   // controller 8, handheld

// 0xFFFFFFFFD0012278  embeddedfs open()
if (name == "…/main.npdm")
    mode = (g_buttons & 0x40) ? 1        // L: nothing served, real Album
         : (g_buttons & 0x80) ? 2        // R
         :                      0;
switch (name) {
case "…/main.npdm": return mode == 0 ? blob(0xFFFFFFFFD0055260, 0x3CC)
                         : mode == 2 ? blob(0xFFFFFFFFD004ADCC, 0x3CC) : ENOENT;
case "…/main":      return mode == 0 ? blob(0xFFFFFFFFD004B198, 0xA0C5)  // NSO
                         : mode == 2 ? blob(0xFFFFFFFFD0041CD8, 0x90F1)  // NSO
                         : ENOENT;
case "…/rtld.stub": return mode != 1 ? blob(1 byte) : ENOENT;            // rtld not loaded
default:            return ENOENT;
}
```

Both embedded `main` NSOs are libnx programs. After LZ4 decompression, the default one contains `embeddedfs:/menu`, `sdmc:/boot.dat`, AES tables and `hb:ldr`, and the R-variant contains `sdmc:/hbmenu.nro` and `hb:ldr`. So opening Album starts a loader for ROMMENU, holding R starts one for `hbmenu.nro`, and holding L opens the real Album. The default variant presumably reads ROMMENU out of `boot.dat` and decrypts it; I didn't disassemble either NSO.

### Guest program

The sensitive logic is in a MIPS guest with three entry selectors:

- **0, init:** CRC-32s the 256-byte license. If a later check doesn't match, it sets a tamper flag.
- **1, game-card sdmmc command:** runs the controller emulation described below. If the tamper flag is set, a counter starts, and after 20,001 commands the guest clears the "active" flag, after which every command resets the emulated card.
- **2, process load:** for es (`0100000000000033`), if a license is present, checks 12 per-build offsets for one instruction word and overwrites the first match with `mov x0,#0; ret`. For ssl (`0100000000000024`), it finds its site the same way and installs a trampoline to the stealth-mode gate at `0xFFFFFFFFD000005C`. With stealth mode on, the hooked function returns `0xCC7B`. With it off, the function runs normally. For `0100000000000012`, it runs the presence check and discards the result. "Present" only means the 256 license bytes aren't all the same value; the signature isn't checked here.

The guest also checksums its own code and the Loader image against stored values. A mismatch sets the tamper flag.

The host enters the guest at address 0 with a 64-bit host pointer in `a0:a1` and the selector in `a2`, and steps it until `pc` reaches `0x20`. In the code below, short addresses are guest addresses and host addresses use the link address `0xFFFFFFFFD0000000`:

```c
// 0x28: the stub at 0x0 calls it, then falls through to 0x20 (stop)
u32 guest_main(void *args /* a0:a1 */, u32 selector /* a2 */) {
    if (selector == 0)      license_crc_check();       // 0x128, from sx_worker_thread 0xFFFFFFFFD000F658
    else if (selector == 1) on_sdmmc_request(args);    // 0x62C, from sdmmc_hook 0xFFFFFFFFD000F754 (in FS)
    else if (selector == 2) on_process_load(args);     // 0x1520, from 0xFFFFFFFFD0011C74
    return 0;                                          // 0x74: move $v0, $zero
}

u32 lic_crc_set   = 0xFFFFFFFF;  // 0x2A34
u32 lic_rechecked = 0xFFFFFFFF;  // 0x2A38
u32 lic_crc;                     // 0x3248
u32 tampered, tamper_count;      // 0x3250, 0x324C

// 0x128
void license_crc_check(void) {
    u32 crc = crc32_mpeg2(get_license(), 256);    // 0x8D51EA2D: table 0xFFFFFFFFD00562C4 (poly 0x04C11DB7), init 0xFFFFFFFF
    if (lic_crc_set != 1) {                       // first run: the Loader process at startup
        lic_crc = crc;
        lic_crc_set = 1;
    } else if (crc != lic_crc) {
        tampered = 1;
        tamper_count = 0;
    }
}

// 0x80, on game-card ReadPage (card command 0x5B / 0x21)
void license_recheck(void) {
    u8 cid[16], lic[256];
    if (lic_rechecked == 1)
        return;
    if (fsp_get_mmc_cid(cid) == 0) {              // 0x12E0: fsp-srv cmd 1, cmd 400 OpenDeviceOperator, cmd 100 GetMmcCid
        memcpy(lic, get_license(), 256);
        if (license_rsa_verify(lic, cid) != 0) {  // 0x1434: 00 01 FF..FF 00 || SHA-256(CID), key 0x292C, e 0x2928 = 65537
            tampered = 1;
            tamper_count = 0;
        }
    }
    license_crc_check();
    lic_rechecked = 1;
}

// 0x17DC, on game-card GetCardHeader (op 14)
void self_check(void) {
    lic_rechecked = 0;                            // re-arm license_recheck for the next ReadPage
    if (crc32_mpeg2(guest_image /* guest 0x0 */, 0x2A30) != 0x1E33E16D           // 0x2A3C
     || crc32_mpeg2((void *)0xFFFFFFFFD0000000, 0x5D000) != 0x71C10DAE) {      // 0x2A44, 0x2A40: Loader .text + .rodata
        tampered = 1;
        tamper_count = 0;
    }
}
```

Selector 2 doesn't search for a pattern. Like the kernel payload, it tests a list of per-build offsets for one expected instruction word:

```c
// 0x1520; args built by 0xFFFFFFFFD0011C74 for each NSO the Loader maps
struct load_args { u64 title_id; u64 code; u32 size; u32 module; };

void on_process_load(struct load_args *a) {
    u32 *p;
    if (a->module != 1)                           // NSO index 1, presumably main
        return;
    if (a->title_id == 0x0100000000000033 && license_present()) {         // es
        p = match_at_offsets(a->code, a->size, es_offsets /* 0x28B8 */, 12,
                             &es_word /* 0x28B4: 0xA9BD57F6 stp x22,x21,[sp,#-0x30]! */, 1);
        if (p) {
            p[0] = 0xD2800000;                    // mov x0, #0
            p[1] = 0xD65F03C0;                    // ret
        }
    } else if (a->title_id == 0x0100000000000024 && license_present()) {  // ssl
        p = match_at_offsets(a->code, a->size, ssl_offsets /* 0x288C */, 10,
                             &ssl_word /* 0x2888: 0xF81C0FF7 str x23,[sp,#-0x40]! */, 1);
        if (p) {
            p[0] = 0x100000C9;                                 // adr x9, p + 0x18
            p[1] = ((u64)p & 4) ? 0x58000048 : 0x58000068;     // ldr x8, literal (8-byte aligned)
            p[2] = 0xD61F0100;                                 // br x8
            *(u64 *)(((u64)p + 16) & ~4) = 0xFFFFFFFFD000005C; // literal
        }
    } else if (a->title_id == 0x0100000000000012) {
        license_present();                        // result discarded
    }
}
// es offsets:  0x9A5C x3, 0x9ACC x2, 0x9BC0, 0xC684 x2, 0xFC10 x2, 0x401B0 x2
// ssl offsets: 0x25F6C x2, 0x261C0, 0x2AAF0 x2, 0x2B2AC, 0x2E4F0 x2, 0x1FB4A0 x2

// 0x1344
int license_present(void) {
    u8 *l = get_license();
    return memcmp(l, l + 1, 255) != 0;
}

// 0xFFFFFFFFD0014918, service 0xDFADDB6D
void *match_at_offsets(u8 *base, u64 size, const u32 *offs, int n, const u32 *want, int nwant) {
    for (int i = 0; i < n; i++)
        if (offs[i] <= size && *(u32 *)(base + offs[i]) == want[0])  // nwant = 1 at both call sites
            return base + offs[i];
    return NULL;
}

// 0xFFFFFFFFD000005C -> 0xFFFFFFFFD0000458, entered with x9 = p + 0x18
if (stealth_get())                     // g_stealth_mode 0xFFFFFFFFD0067158 (tx 134)
    return 0xCC7B;
// otherwise it replays the six displaced instructions
//   str x23,[sp,#-0x40]!; stp x22,x21,[sp,#0x10]; stp x20,x19,[sp,#0x20];
//   stp x29,x30,[sp,#0x30]; add x29,sp,#0x30; mov x20,x1
// and continues with br x9
```

The guest calls 31 native services. The 32-bit service ID goes in `$v0`, arguments go in `a0`–`a3` and then on the guest stack at `sp+0x10`, and host pointers are passed as two 32-bit halves:

```c
// guest_step 0xFFFFFFFFD000FE84, SPECIAL funct 1
// memory (64-bit host pointers)
0x15B38CC2                            guest -> host pointer
0x06C1D770 / 0xD524685A / 0xE3AE0648  read u64 / u32 / u8
0x860772F4 / 0x93C5CDE4               write u64 / u32
0x29D51CC1 / 0x7F429CD6               memcpy host
0x7FE29BD7                            memcpy guest
0x6C94402B / 0xF1A7E760               memset host / guest
0x5F2EF739 / 0x8C9CF7E3               memcmp host / guest
// crypto
0xBAD446C7                            SHA-256
0x8D51EA2D                            CRC-32/MPEG-2
0xFE3467BC                            RSA modexp
0xF959EF26                            RSA-OAEP encrypt (0xFFFFFFFFD000BA44)
0x00AAC99F                            game-card session key (0xFFFFFFFFD000BD28)
0x8982D648                            set session AES key
0xB360DFEE                            session AES-CTR
0x80BB007B / 0xE80DC431               AES-128-CBC encrypt / decrypt
// system
0xF733BD65                            license pointer (0xFFFFFFFFD0062370)
0xA11C455E                            host scratch buffer
0xDFADDB6D                            match_at_offsets
0xBB6BF9FA                            xci_read_sectors (0xFFFFFFFFD0011250)
0x79102A5F                            get service by name
0x23542301                            build IPC request in TLS
0x88E3968E                            svcSendSyncRequest
0x2BDF6C1C                            parse IPC reply
0x0962A008                            close session
default:
    udelay(100000);                         // TIMERUS via 0xFFFFFFFFFF205010
    pmic_write(0x41, pmic_read(0x41) ^ 2);  // ONOFF_CNFG1.PWR_OFF: power off
    for (;;);
```

The host dispatcher accepts 46 IDs, and 7 of them are no-ops. An unknown ID powers the console off, using the same PMIC write as the stage2 update routine.

### Game-card controller emulation

The emulation impersonates the game-card controller's side of the authentication handshake with FS. It never has to break any cryptography to do this.

1. **Certificate read.** It returns an embedded Nintendo certificate (`CN=LOTUS3`, issuer `LOTUS_CA1`, valid 2016–2046). This is public data. Every real Lotus3, the game-card controller chip in the console, presents the same kind of certificate.
2. **Host certificate write.** It takes the host's RSA modulus from the certificate FS writes (offset 304) and stores it.
3. **Controller random value.** It encrypts a fixed 32-byte value with RSA-OAEP to the host's modulus (exponent 65537) and sends it. Encrypting to the host only needs the host's public key, so this step needs no secrets either.
4. **Host random value.** In the real protocol, FS would send its own random value encrypted to the controller's key. The emulator can't decrypt that value because it doesn't have the controller's private key. Instead, it ignores the value and assumes it is 32 bytes of `0x11`. That assumption holds because of a patch in FS, which replaces the host's random generator with a function that fills the buffer with `0x11`.
5. **Session key.** Both sides now know both random values. The emulator derives the session key as HMAC-SHA256(32-byte constant, fixed value ‖ `0x11`×32). The first 16 bytes are the AES key and the next 16 are the IV. The 32-byte constant differs by firmware type, and I didn't find where the constants come from.

The emulator works on SD commands: CMD60 carries a 64-byte operation header, CMD18 reads data from the controller, and CMD25 writes data to it.

Its state is a single global at guest `0x3260`. Because the Loader image is mapped into every process, that state is shared with FS:

```c
// 0x62C (selector 1). args = { port, cmd, data, out } from sdmmc_hook (port base & 0xFFF == 0x200)
void on_sdmmc_request(struct sdmmc_args *a) {
    struct gc_state *s = &gc;                     // 0x3260
    u32 status;
    // ... out->field = data->field (FS's transfer bookkeeping)

    if (s->active != 1)                           // +0x194
        gc_reset(s);                              // 0x12A0: status 0x804, secure = 0, type-3 constants, active = 1
    if (tampered && ++tamper_count >= 0x4E21)     // 20001
        s->active = 0;

    struct req r = { a->cmd->index, a->cmd->arg, a->data->buf,
                     a->data->block_size * a->data->num_blocks };
    gc_command(s, &r, &status);                   // 0x908
    write_response(a->port, status, a->cmd->resp_type);  // 0x874: field offsets per FS build (0x5BC)
}

// 0x908
int gc_command(struct gc_state *s, struct req *r, u32 *status) {
    *status = s->status;                          // +0x08
    if (r->cmd == 13) {                           // SEND_STATUS
        if (++s->cmd13_run >= 4) {                // +0x1DC
            s->status = 0x804;
            s->secure = 0;                        // +0x181
        }
    } else {
        s->cmd13_run = 0;
    }

    switch (r->cmd) {
    case 60: {
        if (s->secure)
            aes_ctr(s->ctr /* +0x44 */, r->buf, 64);   // 0xB360DFEE
        u8 op = r->buf[0];
        if (op == 10) {                           // ChangeModeToSecure
            s->op = 10;
            s->secure = 1;
            memcpy(s->ctr, s->iv, 16);
            aes_set_key(s->key);                  // 0x8982D648
        } else if (op == 16) {                    // SendCardCommand
            s->op = 16;
            memcpy(s->card_cmd /* +0x19C */, r->buf, 64);
        } else {
            s->op = (op <= 9 || op == 11 || op == 12 || op == 14 || op == 15 || op == 17 || op == 18) ? op : 0;
        }
        return 0;
    }
    case 13: case 61: return 0;
    case 18: return gc_read(s, r);                // by s->op
    case 25: return gc_write(s, r);               // by s->op
    }
    return 0;
}
```

The handshake ops, with each `case` written as a separate handler:

```c
// CMD25, op 1 (SendFirmware): the firmware is discarded, one byte picks the constants
if (r->len >= 0x200) {
    s->fw_type = r->buf[0x110];                   // +0x180
    if (s->fw_type == 1) { s->oaep_lhash = 0x1BE4; s->unused = 0x1BA4; s->hmac_key = 0x1BC4; }
    if (s->fw_type == 3) { s->oaep_lhash = 0x1C44; s->unused = 0x1C04; s->hmac_key = 0x1C24; }  // also the reset default
}
s->status = 0x800;

// CMD18, op 2 (ReceiveCertificate)
if (r->len >= 0x400)
    memcpy(r->buf, lotus3_cert /* 0x2468 */, 1024);

// CMD25, op 3 (SendSocCertificate)
if (r->len >= 0xF0)
    memcpy(s->host_modulus /* +0x74 */, r->buf + 0x130, 256);

// CMD18, op 4 (ReceiveRandomValue)
if (r->len >= 0x200) {
    s->my_random = 0x2868;                        // 81F1CED5 E3079968 ... 6E0831A7
    memset(r->buf, 0xFF, 512);
    memcpy(r->buf, my_random, 32);
    rsa_oaep_encrypt(r->buf, 32, s->host_modulus, /* e */ "\x01\x00\x01" /* 0x1C64 */, 3,
                     /* lhash */ s->oaep_lhash, /* seed */ guest_ptr(0));  // 0xF959EF26
}

// CMD25, op 5 (SendRandomValue)
u8 out[32];
gc_session_key(s->hmac_key, my_random /* 0x2868 */, host_random /* 0x2908 */,
               out, s->hash16 /* +0x182, never read */);   // 0x00AAC99F
memcpy(s->key /* +0x24 */, out, 16);
memcpy(s->iv  /* +0x34 */, out + 16, 16);

// CMD25, op 8 (SendHostChallenge)
aes128_cbc_decrypt(s->key, s->iv, r->buf, 512);  // 0xE80DC431
memcpy(s->challenge /* +0x54 */, r->buf, 32);

// CMD18, op 9 (ReceiveChallengeResponse)
memset(r->buf, 0xFF, 512);
sha256(s->challenge, 32, r->buf);                 // 0xBAD446C7
aes128_cbc_encrypt(s->key, s->iv, r->buf, 32);    // 0x80BB007B
```

Each firmware type has three constants: the OAEP label hash, the HMAC key, and a third that the guest stores but never reads. The challenge response is the encrypted SHA-256 of FS's challenge, not the challenge itself.

Both native routines, from the host:

```c
// 0xFFFFFFFFD000BD28 (service 0x00AAC99F)
void gc_session_key(const u8 k[32], const u8 a[32], const u8 b[32], u8 out[32], u8 out16[16]) {
    u8 pad[64] = {0};
    memcpy(pad, k, 32);
    xor(pad, 0x36, 64);  u8 in[32] = sha256(pad || a || b);
    xor(pad, 0x6A, 64);  /* now k ^ 0x5C */  out = sha256(pad || in);   // HMAC-SHA256(k, a || b)
    memcpy(out16, sha256(a || b), 16);
}

// 0xFFFFFFFFD000BA44 (service 0xF959EF26)
int rsa_oaep_encrypt(u8 em[256], u32 len, const u8 *n, const u8 *e, u32 elen, const u8 lhash[32], const u8 *seed) {
    memmove(em + 256 - len, em, len);
    memset(em, 0, 256 - len);
    if (seed) memcpy(em + 1, seed, 32);
    memcpy(em + 33, lhash, 32);
    em[255 - len] = 0x01;
    mgf1_sha256_xor(em + 33, 0xDF, em + 1, 32);   // 0xFFFFFFFFD000B938
    mgf1_sha256_xor(em + 1, 0x20, em + 33, 0xDF);
    return rsa_modexp(em, n, e, elen) != 0;        // 0xFFFFFFFFD000BA18 -> 0xFFFFFFFFD001398C
}
```

The guest passes guest address `0` as the OAEP seed, which the host translates to the start of the guest image (`0xFFFFFFFFD00634B8`, `FFA44678…CE58A37B`). With a fixed seed and a fixed message, the ciphertext for a given host key is always the same.

No private-key operation exists anywhere in the emulator. The KIP doesn't contain a factor of the certificate's modulus, and no 256-byte window of the emulator's data works as the private exponent. The whole bypass relies on patching the host's RNG so its "secret" is predictable, not on any leaked key.

## Conclusion

This was a fun exercise, primarily due to the seemingly useless ROMs packed in the binaries.

What I couldn't close:

- **payloadA0's second layer.** I haven't found the code that removes it and copies the records to `0xBFCF0000…`. The key and counter in payload98's data have no visible reference. The 6502 opcode handlers are the first place I'd look.
- **The brick precondition.** The routine only scrambles a BCT copy whose bytes `0x10–0x1F` are all zero. I didn't check that against a real BOOT0 dump, and I only ran the routine in emulation.
- **The game-card constants.** I didn't find where the 32-byte per-firmware-type constants come from.
- **The emuNAND device.** The NX bootloader hooks and the Loader both send remapped requests back through the same controller object, so I couldn't confirm which device the image lives on.
- **Two unknown fields.** The `check` word in payloadA0's records isn't a CRC-32 or a byte or word sum, and I don't know what the decoy table's 16-byte header means.
- **The Album NSOs.** I didn't disassemble either one, so how the default variant loads ROMMENU is a guess.

TLDR: Selling piracy shitware won't get you out the hood, it'll just send you to federal prison and put you on a watch list.

## Samples

Everything analysed above, as files. "Decrypted" means the outer AES-CTR layer from `boot.dat` is removed, so each file is the region as it sits in memory at its load address. "Chunk-unpacked" layers also have their self-decrypting chunks decrypted in place, at `X + 0x300000`.

### Original

| File | Contents | Size | SHA-256 |
|---|---|---|---|
| [`boot.dat`](/samples/sxos/boot.dat) | Original `boot.dat` V2.0.1, as shipped | 16,495,856 | `a97f81069e508b9d4482b61069199ed2a65a44a0c5cb5471edc3f8b06ef0854f` |

### Decrypted regions

| File | Contents | Size | SHA-256 |
|---|---|---|---|
| [`stage2_40020000.bin`](/samples/sxos/decrypted/init/stage2_40020000.bin) | stage2 (BPMP), load `0x40020000` | 41,808 | `2215c29c863a9fc15bf784961f7d691119415ed8af1bae08e4490e4d4cbc9f75` |
| [`arm64_80FFFE00.bin`](/samples/sxos/decrypted/init/arm64_80FFFE00.bin) | arm64 init (CPU0, EL3), load `0x80FFFE00` | 222,064 | `c95d637b19bd2487a5ff7ef51f2db3990ff13afaf4f2db0284563bc5869bb791` |
| [`payload_80000000.bin`](/samples/sxos/decrypted/payloads/payload_80000000.bin) | payload80, load `0x80000000` | 1,530,768 | `355bef1fe6bf4f7198f5995c80582f74dc9d63b0e2c9a9a56ee6192b37956461` |
| [`bootloader_88000000.bin`](/samples/sxos/decrypted/bootloader/bootloader_88000000.bin) | Bootloader + assets, load `0x88000000` | 5,288,960 | `87138c0e191b75a251029938ef6e18c01fbb0832ce8afe63d26192974791e1ff` |
| [`payload_90000000.bin`](/samples/sxos/decrypted/payloads/payload_90000000.bin) | payload90, load `0x90000000` | 1,006,368 | `f7bf51873b3e76f4be996173f79d10f59c2259341881bb05d3428748e077e409` |
| [`payload_98000000.bin`](/samples/sxos/decrypted/payloads/payload_98000000.bin) | payload98 (BPMP, Supervision emulator), load `0x98000000` | 770,704 | `8cdf286d164c08c77f275f52dcc8869afbe5a0a1da58daf6bdff3ba980ec634d` |
| [`payload_A0000000.bin`](/samples/sxos/decrypted/payloads/payload_A0000000.bin) | payloadA0, first layer removed | 434,928 | `6db36eaa6f1aa3360b4890dc35e12bea5d27e876fee3d5307ef1793c1a1b4074` |
| [`payload_A0000000_dec.bin`](/samples/sxos/decrypted/payloads/payload_A0000000_dec.bin) | payloadA0, both layers removed (record table) | 434,928 | `5e2045bebe13082a899497b25820d759025b9c435d0acafd6aa3834eedf2682a` |
| [`pk11_patcher_BFCF0000.bin`](/samples/sxos/decrypted/patchers/pk11_patcher_BFCF0000.bin) | package1 patcher, load `0xBFCF0000` | 10,512 | `f319241e03130b40c3e0ff54e8c1bc7c0cc2494cd45cc9200467ffc9c084502e` |
| [`kip_patcher_BFD00000.bin`](/samples/sxos/decrypted/patchers/kip_patcher_BFD00000.bin) | package2 patcher, load `0xBFD00000` | 7,696 | `03e840f9f47d6a47879342f138f7b8953faaf47857277600ff3162798bfbc44c` |
| [`kernel_patcher_BFE00000.bin`](/samples/sxos/decrypted/patchers/kernel_patcher_BFE00000.bin) | SX region with kernel payloads, load `0xBFE00000` | 22,656 | `580416083e048cea9081907cf67a0b12ba4a0367c14d34fcddfd924dfa7f22b7` |
| [`kip_loader_BFE05880.bin`](/samples/sxos/decrypted/kips/kip_loader_BFE05880.bin) | SX Loader KIP (compressed KIP1) | 272,672 | `f44fdbfa5d280c308196742f6bc0183a0fe581d3e81f1a80f4677dd9c63ba7a8` |
| [`kip_loader_BFE05880_Loader.bin`](/samples/sxos/decrypted/kips/kip_loader_BFE05880_Loader.bin) | SX Loader KIP, decompressed | 442,368 | `cdb6c573b5d98a6b72857c8c073b83aa2df31115686a26c54c0808ace6d6f4e2` |
| [`kip_sm_BFE481A0.bin`](/samples/sxos/decrypted/kips/kip_sm_BFE481A0.bin) | SX sm KIP (compressed KIP1) | 41,648 | `beca521d1374e0f023b424bdc6c1da51d4e96ee608c5acae44072e701fc5c18f` |
| [`kip_sm_BFE481A0_sm.bin`](/samples/sxos/decrypted/kips/kip_sm_BFE481A0_sm.bin) | SX sm KIP, decompressed | 81,920 | `8c4213558c7d69b2027873151747784c19065cb80d1717afc12c2d30a7194cc6` |
| [`kip_fsmitm_BFE52450.bin`](/samples/sxos/decrypted/kips/kip_fsmitm_BFE52450.bin) | fs_mitm KIP "y so salty" (compressed KIP1) | 78,720 | `fd95c2e0bc8e4ec39fae77343888104d5607e4d6bddb1f241dbca4874832ab9b` |
| [`kip_fsmitm_BFE52450_y_so_salty.bin`](/samples/sxos/decrypted/kips/kip_fsmitm_BFE52450_y_so_salty.bin) | fs_mitm KIP, decompressed | 143,360 | `b94c2d6c41d3c53232091411049d54ce6630be1ce500280922a2c2dc01346b7f` |
| [`ROMMENU.bin`](/samples/sxos/decrypted/apps/ROMMENU.bin) | ROMMENU (NRO) | 1,462,272 | `b307cabf953f83a37633786fc7d88bc3b17db878f2f0347ffa3e0df73d8e96cc` |

### Decoy chain

| File | Contents | Size | SHA-256 |
|---|---|---|---|
| [`payload_90000000_A81750.bin`](/samples/sxos/decrypted/decoy/payload_90000000_A81750.bin) | Decoy `0x90000000` layer (boot.dat `0xA81750`) | 1,006,960 | `805a5165af602a1aa4985e9b520db1af2b040a3d7b8099fae1b15f03a5e256e7` |
| [`payload_98000000_B774C0.bin`](/samples/sxos/decrypted/decoy/payload_98000000_B774C0.bin) | Decoy BPMP layer (boot.dat `0xB774C0`) | 771,008 | `7df3b6fa655f03363adcadebe5f907c632d964dba528f5b430e834188449b1c1` |
| [`payload_A0000000_C33880.bin`](/samples/sxos/decrypted/decoy/payload_A0000000_C33880.bin) | Decoy table, first layer removed | 26,048 | `60e061c65dd9f9e91a5bc672e07bff0a013f31ca8a01a966874a48b444d5616b` |
| [`payload_A0000000_C33880_dec.bin`](/samples/sxos/decrypted/decoy/payload_A0000000_C33880_dec.bin) | Decoy table, both layers removed | 26,048 | `2817a837f5bcacf8180c9f0b12207b12a3651188b3f5e8853042a42fe4e04eb1` |
| [`4003D000.bin`](/samples/sxos/decrypted/decoy/table/4003D000.bin) | Decoy record: package1.1 patcher, load `0x4003D000` | 8,624 | `28f9901345df056531de22f913c13e4903b50b1f32b29246982aba350aaa465f` |
| [`BFD00000.bin`](/samples/sxos/decrypted/decoy/table/BFD00000.bin) | Decoy record, load `0xBFD00000` | 944 | `8423fe3853d15ff02e8df341c5b74f6f956c0b164040fb88ea9c07948f703ce7` |
| [`BFE00000.bin`](/samples/sxos/decrypted/decoy/table/BFE00000.bin) | Decoy record, load `0xBFE00000` | 12,304 | `ee385c7add498555994fecf99d557dae6206128a9a3b856577e5ec456b665595` |
| [`BFE03010.bin`](/samples/sxos/decrypted/decoy/table/BFE03010.bin) | Decoy record: size-prefixed `NXTX` KIP, load `0xBFE03010` | 3,908 | `ed08625ebc52cb7a8d9fb2e5ca89638c10a82ce202c15a4e67654325a16cb2d5` |

### Chunk-unpacked native layers

| File | Contents | Size | SHA-256 |
|---|---|---|---|
| [`payload80_unpacked.bin`](/samples/sxos/unpacked/payload80_unpacked.bin) | payload80 with all 116 chunks decrypted in place | 4,494,400 | `78dd1007d43930a2357a8703e15beb78c92bd69b8f4e9c854c3670c6566c0b40` |
| [`payload90_unpacked.bin`](/samples/sxos/unpacked/payload90_unpacked.bin) | payload90 with chunks decrypted | 3,960,304 | `b7b1ef21b5a4d2165bbebf28411ca2c6b2d21de61a5b616c54cf54c18974126d` |
| [`payload98_unpacked.bin`](/samples/sxos/unpacked/payload98_unpacked.bin) | payload98 with chunks decrypted | 3,794,400 | `4b156a31129aee13f4a906d6edd2499ed7a4be93542e6ed19bd18adfdc7e7aad` |
| [`payload90_A81750_unpacked.bin`](/samples/sxos/unpacked/payload90_A81750_unpacked.bin) | Decoy `0x90000000` layer with chunks decrypted | 4,004,040 | `952130645cb4f6263a0fa7ea906b3013bc0822f2f7feb9110c0a1fd63bf6a04e` |
| [`payload98_B774C0_unpacked.bin`](/samples/sxos/unpacked/payload98_B774C0_unpacked.bin) | Decoy BPMP layer with chunks decrypted | 3,796,604 | `a2def2209af8b138551fe7f49bfce6759a3d41ca1d86057cdcdec1dae540ccf0` |
