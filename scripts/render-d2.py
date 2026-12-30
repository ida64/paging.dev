#!/usr/bin/env python3
"""Render every ```d2 block under content/ to assets/d2/<sha256>.svg.

layouts/_markup/render-codeblock-d2.html looks the file up by the same hash.
SVGs no longer referenced by a post are deleted.
"""
import hashlib
import pathlib
import re
import subprocess

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / "assets" / "d2"
FENCE = re.compile(r"^```d2\b[^\n]*\n(.*?)^```\s*$", re.M | re.S)
D2 = ["d2", "--theme", "0", "--pad", "8", "--scale", "0.85", "--no-xml-tag", "-", "-"]
# Prepended to every block; a block can override any of it.
PRELUDE = """
vars: {
  d2-config: {
    layout-engine: elk
    theme-overrides: {B1: "#1f3fd0"; N1: "#111111"; N2: "#5c5f66"}
    data: {
      elk-nodeNodeBetweenLayers: 44
      elk-edgeNodeBetweenLayers: 22
      elk-edgeEdgeBetweenLayers: 18
      elk-padding: "[top=44,left=24,bottom=24,right=24]"
      elk-feedbackEdges: true
    }
  }
}
classes: {
  start.style: {fill: "#1f3fd0"; font-color: "#ffffff"}
  end.style: {fill: "#dfe5fa"}
  cond: {
    shape: diamond
    style: {fill: "#fff3d1"; stroke: "#a87400"}
  }
  good.style: {fill: "#e2f3e2"; stroke: "#2e7d32"}
  bad.style: {fill: "#fde7e4"; stroke: "#c0392b"}
  decoy.style: {fill: "#f3f4f7"; stroke: "#5c5f66"; stroke-dash: 4}
}
**.style.border-radius: 0
**.style.bold: false
(** -> **)[*].style.border-radius: 0
(** -> **)[*].style.stroke: "#5c5f66"
"""

OUT.mkdir(parents=True, exist_ok=True)
used = set()
for post in sorted((ROOT / "content").rglob("*.md")):
    for block in FENCE.findall(post.read_text()):
        source = block.strip()
        path = OUT / f"{hashlib.sha256(source.encode()).hexdigest()}.svg"
        svg = subprocess.run(D2, input=(PRELUDE + source).encode(), stdout=subprocess.PIPE, check=True).stdout
        path.write_bytes(svg)
        used.add(path)
        print(f"{post.relative_to(ROOT)} -> {path.relative_to(ROOT)}")
for stale in set(OUT.glob("*.svg")) - used:
    stale.unlink()
