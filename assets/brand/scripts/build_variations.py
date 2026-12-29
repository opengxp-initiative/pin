#!/usr/bin/env python3
"""Build six review concepts without replacing production assets."""
from build_vectors import BrandBuilder, ROOT, INK, TEAL, PAPER, MIST, DATUM_PIN

CONCEPTS = [
    ("opengxp-01-stack", "01 / Stack", "OPEN / GxP, set as one compact tile."),
    ("opengxp-02-frame", "02 / Open frame", "The same two lines, with room to breathe."),
    ("opengxp-03-g", "03 / Refined G", "A softer G with a cleaner open aperture."),
    ("pin-01-corner", "01 / Corner", "A small pyramid inside the P counter."),
    ("pin-02-needle", "02 / Needle", "The P stem becomes an abstract pin point."),
    ("pin-03-facet", "03 / Facet", "A detached pin head at the P shoulder."),
]
REFINED_G = "M104 22H50C31 22 20 33 20 52V78C20 97 31 108 50 108H104V62H66V80H84V88H50C43 88 40 85 40 78V52C40 45 43 42 50 42H104Z"
NEEDLE = "M24 96V16H80C94 16 104 26 104 40V72C104 86 94 96 80 96H48L36 116Z M48 40V72H80V40Z"
FACET = "M24 112V16H72V48H104V72C104 86 94 96 80 96H48V112Z M48 40V72H80V48H72V40Z M92 12L108 40H76Z"


class VariationBuilder(BrandBuilder):
    def build(self):
        (ROOT / "variations").mkdir(exist_ok=True)
        themes = {"light": (TEAL, INK, PAPER), "dark": (MIST, PAPER, INK),
                  "mono-black": ("#000000", "#000000", "#FFFFFF"),
                  "mono-white": ("#FFFFFF", "#FFFFFF", "#000000")}
        for slug, label, _ in CONCEPTS:
            word = "OpenGxP" if slug.startswith("opengxp") else "Pin"
            for theme, (mark, text, inverse) in themes.items():
                body = self.symbol(slug, mark, inverse)
                self.save(f"variations/{slug}-mark-{theme}.svg", 128, 128,
                          body, f"{word} {label}, {theme}")
                width = 154 + self.width(word, 106, 164, 8)
                body += self.text(word, 154, 95, 106, text)
                self.save(f"variations/{slug}-logo-{theme}.svg", width, 128,
                          body, f"{word} {label} logo, {theme}")
            tile = self.rect(100, 100, 824, 824, TEAL, 184)
            tile += '<g transform="translate(132 132) scale(5.9375)">'
            tile += self.symbol(slug, PAPER, TEAL, tile=True) + '</g>'
            self.save(f"variations/{slug}-app.svg", 1024, 1024, tile,
                      f"{word} {label} app study")
        self.build_sheet()

    def symbol(self, slug, color, inverse, tile=False):
        if slug.endswith("stack"):
            body = "" if tile else self.rect(8, 8, 112, 112, color, 22)
            return body + self.stack(color if tile else inverse)
        if slug.endswith("frame"):
            corners = "M32 8H8V32 M96 8H120V32 M8 96V120H32 M96 120H120V96"
            return f'<path d="{corners}" fill="none" stroke="{color}" stroke-width="6" stroke-linecap="round"/>' + self.stack(color)
        if slug.endswith("-g"):
            return self.mark(REFINED_G, color)
        if slug.endswith("corner"):
            return self.mark(DATUM_PIN + " M64 72L80 56V72Z", color)
        if slug.endswith("needle"):
            return self.mark(NEEDLE, color)
        return self.mark(FACET, color)

    def stack(self, color):
        return self.fitted_text("OPEN", 21, 50, 86, color) + self.fitted_text(
            "GxP", 21, 98, 86, color)

    def fitted_text(self, value, x, baseline, width, color):
        advance = sum(self.glyphs[self.cmap[ord(c)]].width for c in value)
        return self.text(value, x, baseline, width * self.units / advance, color)

    def build_sheet(self):
        body = self.rect(0, 0, 1680, 1280, PAPER)
        body += self.text("OpenGxP + Pin", 72, 100, 52, INK)
        body += self.text("Six new directions / 05 October 2026", 72, 146, 25, TEAL)
        body += self.text("OpenGxP", 72, 220, 30, INK)
        body += self.text("Pin / an abstract pin, three ways", 72, 733, 30, INK)
        for index, (slug, label, description) in enumerate(CONCEPTS):
            x = 72 + (index % 3) * 528
            y = 250 if index < 3 else 764
            body += f'<g transform="translate({x} {y}) scale(1.35)">'
            body += self.symbol(slug, TEAL, PAPER) + '</g>'
            body += self.text(label, x, y + 220, 29, INK)
            body += self.text(description, x, y + 257, 20, INK)
            body += self.rect(x, y + 293, 456, 132, INK, 12)
            body += f'<g transform="translate({x+16} {y+303}) scale(.85)">'
            body += self.symbol(slug, MIST, INK) + '</g>'
            word = "OpenGxP" if index < 3 else "Pin"
            if index < 3:
                body += self.fitted_text(word, x + 138, y + 379, 286, PAPER)
            else:
                body += self.text(word, x + 138, y + 379, 62, PAPER)
        body += self.text("Archive / selected: Pin 02 + OpenGxP 02, refined with pyramid corners.",
                          72, 1235, 25, TEAL)
        self.save("previews/variations.svg", 1680, 1280, body,
                  "Three OpenGxP and three Pin logo variations")


if __name__ == "__main__":
    VariationBuilder().build()
