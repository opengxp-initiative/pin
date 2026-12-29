#!/usr/bin/env python3
"""Validate export structure and write or check the exact SHA-256 manifest."""
from pathlib import Path
from io import BytesIO
import argparse
import hashlib
import json
import struct
import xml.etree.ElementTree as ET
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
NS = "{http://www.w3.org/2000/svg}"


class AssetValidator:
    def run(self, check=False):
        entries = [self.inspect(path) for path in sorted(ROOT.rglob("*"))
                   if path.is_file() and path.name != "manifest.json"
                   and "__pycache__" not in path.parts]
        result = {"status": "ready-for-integration", "schema": 1,
                  "root": "assets/brand", "selected_symbols": {"opengxp": "strata", "pin": "needle", "jig": "cradle"},
                  "assets": entries}
        manifest = ROOT / "manifest.json"
        if check:
            assert json.loads(manifest.read_text()) == result, "Manifest drift"
        else:
            manifest.write_text(json.dumps(result, indent=2) + "\n")
        self.check_required_files()
        print(f"PASS: {len(entries)} assets; SVG structure, PNG dimensions/alpha, "
              "ICO frames, ICNS frames and manifest validated.")

    def inspect(self, path):
        data = path.read_bytes()
        entry = {"path": str(path.relative_to(ROOT)), "bytes": len(data),
                 "sha256": hashlib.sha256(data).hexdigest()}
        suffix = path.suffix.lower()
        entry["format"] = suffix[1:]
        if path.parent.name == "variations":
            entry["status"] = "selected-source" if path.name.startswith("pin-02-needle") else "archived-exploration"
        if path.parent.name == "halftone":
            entry["status"] = "selected-source" if path.name.startswith(("01-strata-", "strata-png")) else "exploratory-alternative"
        if path.parent.name in ("logos", "masters", "icons"):
            entry["status"] = "production"
        if "retired" in path.relative_to(ROOT).parts:
            entry["status"] = "superseded"
        if suffix == ".svg":
            svg = ET.fromstring(data)
            assert svg.tag == NS + "svg"
            assert svg.find(NS + "title") is not None
            assert not list(svg.iter(NS + "text")), f"Live text in {path}"
            for element in svg.iter():
                assert all("href" not in key for key in element.attrib)
            entry["viewBox"] = svg.attrib["viewBox"]
        elif suffix == ".png":
            entry.update(self.png_metadata(data))
            if path.name.startswith("pin-app-"):
                size = 1024 if path.stem == "pin-app-icon" else int(path.stem.split("-")[-1])
                assert entry["dimensions"] == [size, size]
                assert entry["alpha_extrema"] == [0, 255]
            elif path.name.startswith("favicon-"):
                size = int(path.stem.split("-")[-1])
                assert entry["dimensions"] == [size, size]
                assert entry["alpha_extrema"] == [0, 255]
            elif path.name.startswith(("opengxp-small-", "opengxp-compact-")):
                size = 16 if path.name.startswith("opengxp-small-") else 32
                assert entry["dimensions"] == [size, size]
                assert entry["alpha_extrema"] == [0, 255]
            elif path.name.endswith("-mark-light-256.png") or path.name.endswith("-mark-dark-256.png"):
                assert entry["dimensions"] == [256, 256]
                assert entry["alpha_extrema"] == [0, 255]
            elif path.name == "apple-touch-icon.png":
                assert entry["dimensions"] == [180, 180]
                assert entry["alpha_extrema"] == [255, 255]
            elif path.parent.name in ("variations", "halftone"):
                size = int(path.stem.split("-")[-1])
                dimensions = [size, round(size * 128 / 683)] if "-logo-" in path.stem else [size, size]
                assert entry["dimensions"] == dimensions
                assert entry["alpha_extrema"] == [0, 255]
        elif suffix == ".ico":
            image = Image.open(path)
            sizes = sorted(image.ico.sizes())
            expected = (16, 32, 48, 64) if path.name == "favicon.ico" else (16, 24, 32, 48, 64, 128, 256)
            assert sizes == [(size, size) for size in expected]
            for size in sizes:
                assert image.ico.getimage(size).convert("RGBA").getextrema()[3] == (0, 255)
            entry["frames"] = [list(size) for size in sizes]
        elif suffix == ".icns":
            entry["frames"] = self.icns_frames(data)
        return entry

    def icns_frames(self, data):
        assert data[:4] == b"icns"
        assert struct.unpack(">I", data[4:8])[0] == len(data)
        offset, frames = 8, {}
        while offset < len(data):
            code = data[offset:offset + 4].decode()
            size = struct.unpack(">I", data[offset + 4:offset + 8])[0]
            assert size > 8 and offset + size <= len(data)
            metadata = self.png_metadata(data[offset + 8:offset + size])
            assert metadata["alpha_extrema"] == [0, 255]
            frames[code] = metadata["dimensions"]
            offset += size
        expected = {"icp4": 16, "icp5": 32, "icp6": 64, "ic07": 128,
                    "ic08": 256, "ic09": 512, "ic10": 1024,
                    "ic11": 32, "ic12": 64, "ic13": 256, "ic14": 512}
        assert frames == {code: [size, size] for code, size in expected.items()}
        assert offset == len(data)
        return frames

    @staticmethod
    def png_metadata(data):
        image = Image.open(BytesIO(data))
        image.load()
        assert image.format == "PNG"
        return {"dimensions": list(image.size), "mode": image.mode,
                "alpha_extrema": list(image.convert("RGBA").getextrema()[3])}

    @staticmethod
    def check_required_files():
        for name in ("pin", "opengxp", "jig"):
            for kind in ("mark", "wordmark", "logo"):
                for theme in ("light", "dark", "mono-black", "mono-white"):
                    assert (ROOT / f"logos/{name}-{kind}-{theme}.svg").is_file()
        for name in ("favicon.svg", "favicon.ico", "apple-touch-icon.png",
                     "pin-app-icon.png", "pin-app-icon.icns", "pin-app-icon.ico",
                     "pin-small.svg", "pin-small-dark.svg",
                     "opengxp-small-light.svg", "opengxp-small-dark.svg",
                     "jig-small.svg", "jig-small-dark.svg", "jig-compact.svg", "jig-compact-dark.svg",
                     "jig-mark-light-256.png", "jig-mark-dark-256.png"):
            assert (ROOT / f"icons/{name}").is_file()
        for kind in ("small", "compact"):
            for theme in ("light", "dark", "mono-black", "mono-white"):
                for suffix in ("svg", "png"):
                    assert (ROOT / f"icons/opengxp-{kind}-{theme}.{suffix}").is_file()
        slugs = ("opengxp-01-stack", "opengxp-02-frame", "opengxp-03-g",
                 "pin-01-corner", "pin-02-needle", "pin-03-facet")
        for slug in slugs:
            for kind in ("mark", "logo"):
                for theme in ("light", "dark", "mono-black", "mono-white"):
                    assert (ROOT / f"variations/{slug}-{kind}-{theme}.svg").is_file()
            for size in (16, 32, 48, 64, 256, 1024):
                assert (ROOT / f"variations/{slug}-app-{size}.png").is_file()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    AssetValidator().run(parser.parse_args().check)
