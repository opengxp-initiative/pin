#!/usr/bin/env python3
"""Bundle the eight transparent Strata PNGs in a reproducible archive."""
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1] / "halftone"


def package_strata():
    files = sorted(ROOT.glob("01-strata-*-1024.png"))
    files += sorted(ROOT.glob("01-strata-*-2048.png"))
    assert len(files) == 8, "Expected four marks and four full logos"
    with ZipFile(ROOT / "strata-png.zip", "w") as archive:
        for path in files:
            entry = ZipInfo(path.name, (1980, 1, 1, 0, 0, 0))
            entry.compress_type = ZIP_DEFLATED
            archive.writestr(entry, path.read_bytes(), compresslevel=9)
    print("Eight Strata PNGs packaged.")


if __name__ == "__main__":
    package_strata()
