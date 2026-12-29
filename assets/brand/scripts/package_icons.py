#!/usr/bin/env python3
"""Package ICO and modern PNG-backed ICNS on any platform."""
from pathlib import Path
import struct
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def package_icons():
    favicon = Image.open(ROOT / "icons/favicon-64.png")
    favicon.save(ROOT / "icons/favicon.ico", sizes=[(s, s) for s in (16, 32, 48, 64)],
                 append_images=[Image.open(ROOT / f"icons/favicon-{s}.png") for s in (16, 32, 48)])
    app = Image.open(ROOT / "icons/pin-app-icon.png")
    app.save(ROOT / "icons/pin-app-icon.ico",
             sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
    frames = {"icp4": 16, "icp5": 32, "icp6": 64, "ic07": 128,
              "ic08": 256, "ic09": 512, "ic10": 1024,
              "ic11": 32, "ic12": 64, "ic13": 256, "ic14": 512}
    chunks = []
    for code, size in frames.items():
        png = (ROOT / f"icons/pin-app-{size}.png").read_bytes()
        chunks.append(code.encode() + struct.pack(">I", len(png) + 8) + png)
    body = b"".join(chunks)
    (ROOT / "icons/pin-app-icon.icns").write_bytes(
        b"icns" + struct.pack(">I", len(body) + 8) + body)
    print("ICO and Mac ICNS packaged.")


if __name__ == "__main__":
    package_icons()
