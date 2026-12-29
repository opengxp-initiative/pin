#!/usr/bin/env python3
"""Layered halftone alternatives, separate from approved production logos."""
import math
import re
from build_vectors import BrandBuilder, ROOT, INK, TEAL, PAPER, MIST
from strata import Strata

CONCEPTS = (
    ("01-strata", "01 / Strata", "Open planes, stacked into a shared foundation."),
    ("02-overprint", "02 / Overprint G", "A solid Archivo G with an offset printed echo."),
    ("03-aperture", "03 / Aperture", "An open ring, with a halftone layer behind it."),
    ("04-weave", "04 / Weave", "Two interlocking links: practice and implementation."),
    ("05-beacon", "05 / Beacon", "A triangular portal, built from overlapping layers."),
    ("06-gxp-layers", "06 / GXP layers", "G, X and P as three overlapping Archivo layers."),
)


class HalftoneBuilder(BrandBuilder):
    def __init__(self):
        super().__init__()
        self.screen_id = 0

    def build(self):
        (ROOT / "halftone").mkdir(exist_ok=True)
        themes = {"light": (TEAL, MIST, INK), "dark": (MIST, TEAL, PAPER),
                  "mono-black": ("#000000", "#000000", "#000000"),
                  "mono-white": ("#FFFFFF", "#FFFFFF", "#FFFFFF")}
        for slug, label, _ in CONCEPTS:
            for theme, (face, layer, text) in themes.items():
                for density in ("fine", "coarse"):
                    body = self.symbol(slug, face, layer, density)
                    self.save(f"halftone/{slug}-mark-{theme}-{density}.svg", 128, 128,
                              body, f"OpenGxP {label} halftone mark, {theme}, {density}")
                    body += self.text("OpenGxP", 169.472, 95, 112, text)
                    self.save(f"halftone/{slug}-logo-{theme}-{density}.svg", 683, 128,
                              body, f"OpenGxP {label} halftone logo, {theme}, {density}")
        self.build_sheet()
        self.build_layers_sheet()

    def symbol(self, slug, face, layer, density):
        if slug.endswith("strata"):
            return self.strata(face, layer, density)
        if slug.endswith("overprint"):
            return self.overprint(face, layer, density)
        if slug.endswith("aperture"):
            return self.aperture(face, layer, density)
        if slug.endswith("weave"):
            return self.weave(face, layer, density)
        if slug.endswith("gxp-layers"):
            return self.gxp_layers(face, layer, density)
        return self.beacon(face, layer, density)

    def strata(self, face, layer, density):
        self.screen_id += 1
        return Strata.full(face, layer, density, f"screen{self.screen_id}")

    def overprint(self, face, layer, density):
        back = self.centered_text("G", 75, 52, 82, face, 850)
        echo = self.centered_text("G", 68, 59, 82, layer, 850)
        front = self.centered_text("G", 57, 70, 82, face, 850)
        return self.screen(back, face, density) + echo + front

    def aperture(self, face, layer, density):
        back = self.ring(76, 50, 41, 26, face)
        echo = self.ring(66, 60, 41, 26, layer)
        front = self.open_ring(53, 73, 41, 26, face)
        return self.screen(back, face, density) + echo + front

    def weave(self, face, layer, density):
        link = "M43 37H85A27 27 0 0 1 85 91H43A27 27 0 0 1 43 37Z M43 53A11 11 0 0 0 43 75H85A11 11 0 0 0 85 53Z"
        back = '<g transform="rotate(38 64 64)">' + self.mark(link, face) + '</g>'
        echo = '<g transform="translate(0 -5) rotate(-38 64 64)">' + self.mark(link, layer) + '</g>'
        front = '<g transform="rotate(-38 64 64)">' + self.mark(link, face) + '</g>'
        return self.screen(back, face, density) + echo + front

    def beacon(self, face, layer, density):
        triangle = "M64 8L118 104H10Z M64 41L39 86H89Z"
        back = '<g transform="translate(0 -3)">' + self.mark(triangle, face) + '</g>'
        echo = '<g transform="translate(0 5)">' + self.mark(triangle, layer) + '</g>'
        front = '<g transform="translate(-1 14) scale(.9)">' + self.mark(triangle, face) + '</g>'
        return self.screen(back, face, density) + echo + front

    def gxp_layers(self, face, layer, density):
        back = self.centered_text("P", 83, 49, 64, face, 850)
        middle = self.centered_text("X", 64, 64, 70, layer, 850)
        front = self.centered_text("G", 45, 79, 70, face, 850)
        return self.screen(back, face, density) + middle + front

    def build_layers_sheet(self):
        body = self.rect(0, 0, 1200, 540, PAPER)
        body += self.text("06 / GXP layers", 48, 58, 32, INK)
        body += self.text("Solid G / tinted X / halftone P", 48, 98, 22, TEAL)
        body += '<g transform="translate(110 146) scale(2.35)">'
        body += self.gxp_layers(TEAL, MIST, "fine") + '</g>'
        body += self.rect(620, 130, 532, 344, INK, 12)
        body += '<g transform="translate(730 146) scale(2.35)">'
        body += self.gxp_layers(MIST, TEAL, "fine") + '</g>'
        body += self.text("OpenGxP / Archivo / Three printed layers", 48, 515, 22, INK)
        self.save("previews/gxp-layers.svg", 1200, 540, body, "OpenGxP G X P letter layers")

    def screen(self, shape, color, density):
        self.screen_id += 1
        key = f"screen{self.screen_id}"
        step, radius = (4, 1.2) if density == "fine" else (7, 2)
        pattern = f'<pattern id="{key}" width="{step}" height="{step}" patternUnits="userSpaceOnUse"><circle cx="{step/2}" cy="{step/2}" r="{radius}" fill="{color}"/></pattern>'
        screened = re.sub(r'fill="[^"]*"', f'fill="url(#{key})"', shape)
        return f'<defs>{pattern}</defs>' + screened

    def build_sheet(self):
        height = 250 + len(CONCEPTS) * 342
        body = self.rect(0, 0, 1600, height, PAPER)
        body += self.text("OpenGxP / Six halftone directions", 64, 92, 44, INK)
        body += self.text("Layered forms. Archivo lettering. / 05 October 2026", 64, 140, 23, TEAL)
        for index, (slug, label, description) in enumerate(CONCEPTS):
            y = 195 + index * 342
            body += self.text(label, 64, y + 28, 28, INK)
            body += self.text(description, 64, y + 64, 20, INK)
            body += f'<g transform="translate(64 {y+86}) scale(1.55)">'
            body += self.symbol(slug, TEAL, MIST, "fine") + '</g>'
            body += self.text("OpenGxP", 338, y + 231, 112, INK)
            body += self.rect(1000, y + 86, 536, 222, INK, 12)
            body += f'<g transform="translate(1026 {y+118}) scale(1.1)">'
            body += self.symbol(slug, MIST, TEAL, "fine") + '</g>'
            body += self.text("OpenGxP", 1200, y + 207, 62, PAPER)
            body += self.text("48px", 1028, y + 284, 17, MIST)
            body += f'<g transform="translate(1090 {y+251}) scale(.375)">'
            body += self.symbol(slug, MIST, TEAL, "fine") + '</g>'
        body += self.text("Strata selected / Five alternatives retained for comparison", 64, height - 40, 22, INK)
        self.save("previews/halftone.svg", 1600, height, body, "Six layered OpenGxP halftone alternatives")

    def ring(self, x, y, outer, inner, color):
        path = f"M{x-outer} {y}a{outer} {outer} 0 1 0 {outer*2} 0a{outer} {outer} 0 1 0 {-outer*2} 0Z M{x-inner} {y}a{inner} {inner} 0 1 0 {inner*2} 0a{inner} {inner} 0 1 0 {-inner*2} 0Z"
        return self.mark(path, color)

    def open_ring(self, x, y, outer, inner, color):
        o, i = outer / math.sqrt(2), inner / math.sqrt(2)
        path = f"M{x+o} {y-o}A{outer} {outer} 0 1 0 {x+o} {y+o}L{x+i} {y+i}A{inner} {inner} 0 1 1 {x+i} {y-i}Z"
        return self.mark(path, color)


if __name__ == "__main__":
    HalftoneBuilder().build()
