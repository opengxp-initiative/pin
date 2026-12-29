#!/usr/bin/env python3
"""Build editable brand geometry and font-independent SVG wordmarks."""
from pathlib import Path
from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.boundsPen import BoundsPen
from strata import Strata

ROOT = Path(__file__).resolve().parents[1]
INK, TEAL, PAPER, MIST = "#172C31", "#176B62", "#F5F4EF", "#B5E3D9"
DATUM_PIN = "M24 112V16H80C94 16 104 26 104 40V72C104 86 94 96 80 96H48V112Z M48 40V72H80V40Z"
PIN = "M24 96V16H80C94 16 104 26 104 40V72C104 86 94 96 80 96H48L36 116Z M48 40V72H80V40Z"
LEGACY_G = "M104 20H48C31 20 20 31 20 48V80C20 97 31 108 48 108H104V60H64V80H84V88H48C43 88 40 85 40 80V48C40 43 43 40 48 40H104Z"
TILE_MICRO = "M5 10V4H9C10.1 4 11 4.9 11 6V8C11 9.1 10.1 10 9 10H7L6 12Z M7 6V8H9V6Z"
MICRO = "M3 10V2H10Q13 2 13 5V7Q13 10 10 10H6L4.5 14Z M6 4V8H10V4Z"
# Jig Cradle: a J whose cup holds a square workpiece at 8-unit clearance. Same canvas,
# 24-unit stroke, top and radius as PIN; the open bowl drops to 104 for optical size.
JIG = "M80 16H104V80C104 94 94 104 80 104H48C34 104 24 94 24 80V64H48V80H80Z M56 56H72V72H56Z"
# 24-unit optical version for 20-31px: whole-pixel 4px stems and floor, a 7px cup and a
# 3px workpiece at 2px clearance, which keeps the master's width (15/24) and square (1/8).
JIG_COMPACT = "M15 3H19V16C19 18.2 17.2 20 15 20H8C5.8 20 4 18.2 4 16V13H8V16H15Z M10 11H13V14H10Z"
# 16-unit optical version for 16-19px: 2px workpiece, 1px clearance.
JIG_MICRO = "M10 2H13V10Q13 13 10 13H6Q3 13 3 10V8H6V11H10Z M7 8H9V10H7Z"
WORDS = {"pin": "Pin", "opengxp": "OpenGxP", "jig": "Jig"}


class BrandBuilder:
    def __init__(self):
        font = TTFont(ROOT / "fonts/Archivo-Variable.ttf")
        self.font = instantiateVariableFont(font, {"wght": 600, "wdth": 100})
        self.glyphs = self.font.getGlyphSet()
        self.cmap = self.font.getBestCmap()
        self.units = self.font["head"].unitsPerEm
        self.fonts = {600: self.glyphs}

    def build(self):
        themes = {"light": (TEAL, INK), "dark": (MIST, PAPER),
                  "mono-black": ("#000000", "#000000"),
                  "mono-white": ("#FFFFFF", "#FFFFFF")}
        for theme, (mark, text) in themes.items():
            for name, word in WORDS.items():
                self.save(f"logos/{name}-mark-{theme}.svg", 128, 128,
                          self.symbol(name, mark), f"{word} mark, {theme}")
                self.save(f"logos/{name}-wordmark-{theme}.svg", self.width(word, 120, 172, 4), 120,
                          self.text(word, 0, 91, 120, text), f"{word} wordmark, {theme}")
                origin = self.wordmark_origin(name)
                self.save(f"logos/{name}-logo-{theme}.svg", origin + self.width(word, 112, 162, 5),
                          128, self.signature(name, mark, text), f"{word} logo, {theme}")
        for name in ("pin-mark", "opengxp-mark", "jig-mark", "pin-wordmark", "opengxp-wordmark", "jig-wordmark"):
            (ROOT / f"masters/{name}.svg").write_text(
                (ROOT / f"logos/{name}-light.svg").read_text())
        self.save("icons/pin-small.svg", 16, 16, self.mark(MICRO, TEAL), "Pin small mark")
        self.save("icons/pin-small-dark.svg", 16, 16, self.mark(MICRO, MIST), "Pin small mark, dark")
        self.build_jig_icons()
        self.build_small_assets()
        tile = self.rect(100, 100, 824, 824, TEAL, 184)
        tile += self.centered_pin(512, 512, 3.6, PAPER)
        self.save("masters/pin-app-icon.svg", 1024, 1024, tile, "Pin app icon")
        flat = self.rect(0, 0, 1024, 1024, TEAL)
        flat += self.centered_pin(512, 512, 3.92, PAPER)
        self.save("masters/pin-touch-icon.svg", 1024, 1024, flat, "Pin touch icon")
        self.build_exploration()
        self.build_contact_sheet()
        self.build_selected_sheet()
        self.build_small_sheet()
        self.build_jig_sheet()

    def build_jig_icons(self):
        for suffix, color, label in (("", TEAL, ""), ("-dark", MIST, ", dark")):
            self.save(f"icons/jig-small{suffix}.svg", 16, 16, self.mark(JIG_MICRO, color),
                      f"Jig small mark{label}")
            self.save(f"icons/jig-compact{suffix}.svg", 24, 24, self.mark(JIG_COMPACT, color),
                      f"Jig compact mark{label}")

    def sized_mark(self, name, size, color):
        """The mark a product shows at one rendered size, including its optical versions."""
        if name == "pin":
            return self.mark(MICRO, color, 0, 0, size / 16) if size < 24 else self.mark(PIN, color, 0, 0, size / 128)
        if size < 20:
            return self.mark(JIG_MICRO, color, 0, 0, size / 16)
        if size < 32:
            return self.mark(JIG_COMPACT, color, 0, 0, size / 24)
        return self.mark(JIG, color, 0, 0, size / 128)

    def build_jig_sheet(self):
        body = self.rect(0, 0, 1200, 860, PAPER)
        body += self.text("Jig / Cradle beside Pin / Needle", 48, 62, 32, INK)
        sizes = ((16, 360), (20, 460), (24, 560), (32, 670), (48, 800), (64, 960))
        for top, background, color, text in ((90, PAPER, TEAL, INK), (370, INK, MIST, PAPER)):
            body += self.rect(0, top, 1200, 280, background)
            body += self.text("Pin", 48, top + 110, 22, text)
            body += self.text("Jig", 48, top + 222, 22, text)
            for size, x in sizes:
                body += self.text(f"{size}px", x - 20, top + 35, 17, text)
                for name, middle in (("pin", top + 100), ("jig", top + 212)):
                    body += f'<g transform="translate({x - size / 2} {middle - size / 2})">'
                    body += self.sized_mark(name, size, color) + '</g>'
        body += '<g transform="translate(48 684) scale(.6)">' + self.signature("pin", TEAL, INK) + '</g>'
        body += '<g transform="translate(560 684) scale(.6)">' + self.signature("jig", TEAL, INK) + '</g>'
        body += self.text("16-19px small / 20-31px compact / 32px+ full Cradle / Archivo wordmarks", 48, 836, 17, INK)
        self.save("previews/jig-sizes.svg", 1200, 860, body, "Jig and Pin marks at actual sizes on two surfaces")

    def build_small_assets(self):
        for theme, color in (("light", TEAL), ("dark", MIST),
                             ("mono-black", "#000000"), ("mono-white", "#FFFFFF")):
            for size in (16, 32):
                name = f"opengxp-small-{theme}" if size == 16 else f"opengxp-compact-{theme}"
                self.save(f"icons/{name}.svg", size, size,
                          self.compact_symbol(size, color), f"OpenGxP {size}px compact mark, {theme}")
        self.save("icons/favicon.svg", 16, 16, self.pin_tile(16), "Pin pixel-fitted favicon")
        self.save("masters/pin-browser-icon.svg", 128, 128, self.pin_tile(128), "Pin browser tile")

    def build_small_sheet(self):
        body = self.rect(0, 0, 1040, 660, PAPER)
        body += self.text("Small icons / same identity, less detail", 48, 62, 32, INK)
        for top, background, color, text in ((90, PAPER, TEAL, INK), (360, INK, MIST, PAPER)):
            body += self.rect(0, top, 1040, 270, background)
            body += self.text("OpenGxP", 48, top + 98, 22, text)
            body += self.text("Pin", 48, top + 204, 22, text)
            for size, x in ((16, 340), (32, 500), (48, 670), (64, 860)):
                body += self.text(f"{size}px", x - 20, top + 35, 17, text)
                symbol = self.compact_symbol(size, color) if size < 48 else (
                    f'<g transform="scale({size / 128})">' + self.symbol("opengxp", color) + '</g>')
                body += f'<g transform="translate({x-size/2} {top+90-size/2})">' + symbol + '</g>'
                body += f'<g transform="translate({x-size/2} {top+196-size/2})">' + self.pin_tile(size) + '</g>'
        body += self.text("16px optical Strata / 32px+ halftone layers / Archivo wordmarks", 48, 644, 17, INK)
        self.save("previews/small-icons.svg", 1040, 660, body, "Refined icons at actual sizes on two surfaces")

    def compact_symbol(self, size, color):
        layer = {TEAL: MIST, MIST: TEAL}.get(color, color)
        if size == 16:
            return Strata.small(color, layer)
        return '<g transform="scale(.25)">' + Strata.full(color, layer, "coarse") + '</g>'

    def centered_text(self, value, center_x, center_y, width, color, weight):
        left, bottom, right, top = self.text_bounds(value, weight)
        scale = width / (right - left)
        x = center_x - width / 2 - left * scale
        baseline = center_y + (top + bottom) * scale / 2
        return self.text(value, x, baseline, scale * self.units, color, weight)

    def pin_tile(self, size):
        body = self.rect(0, 0, size, size, TEAL, size * 184 / 824)
        if size == 16:
            return body + self.mark(TILE_MICRO, PAPER)
        return body + self.centered_pin(size / 2, size / 2, size * 3.6 / 824, PAPER)

    def build_selected_sheet(self):
        body = self.rect(0, 0, 1200, 640, PAPER)
        body += self.text("Aligned signatures / Archivo", 48, 58, 27, INK)
        for name, label, y in (("pin", "Pin / Needle", 114),
                               ("opengxp", "OpenGxP / Strata", 348)):
            body += self.text(label, 48, y - 16, 20, TEAL)
            body += f'<g transform="translate(48 {y}) scale(1.3)">'
            body += self.signature(name, TEAL, INK) + '</g>'
        body += self.text("Shared wordmark size and visible spacing / 06 October 2026", 48, 602, 22, INK)
        self.save("previews/selected-pair.svg", 1200, 640, body, "Aligned OpenGxP and Pin signatures")

    def build_exploration(self):
        body = self.rect(0, 0, 1440, 640, PAPER)
        body += self.text("Three ideas. One decision.", 64, 92, 44, INK)
        body += self.text("Compact geometry exploration / 02 October 2026", 64, 134, 23, TEAL)
        for x, label, line in ((64, "01  Datum / chosen", "A stable reference. An open practice."),
                               (520, "02  Ledger / retired", "Records and professional documentation."),
                               (976, "03  Routing / retired", "Execution and connected systems.")):
            body += self.text(label, x, 468, 27, INK)
            body += self.text(line, x, 510, 20, INK)
        body += self.mark(DATUM_PIN, TEAL, 82, 214, 1.45)
        body += self.mark(LEGACY_G, TEAL, 285, 214, 1.45)
        body += '<g fill="none" stroke="#176B62" stroke-width="20" stroke-linejoin="round">'
        body += '<path d="M568 254H708V366H568Z M596 222H736V334 M624 190H764V302"/>'
        body += '<path d="M1010 352V232H1090V304H1170V208H1238"/></g>'
        body += self.text("Datum selected for clarity, family resemblance and useful small-size geometry.",
                          64, 586, 25, INK)
        self.save("previews/exploration.svg", 1440, 640, body, "Brand exploration")

    def build_contact_sheet(self):
        body = self.rect(0, 0, 1600, 1560, PAPER)
        body += self.text("A reference you can return to.", 80, 111, 52, INK)
        body += self.text("Pin and OpenGxP / identity system / 06 October 2026", 82, 160, 25, TEAL)
        body += '<g transform="translate(80 250) scale(.8)">' + self.signature("pin", TEAL, INK) + '</g>'
        body += self.text("Pin it. Run it. Prove it.", 82, 524, 45, INK)
        body += self.text("The open-source AI harness for regulated environments", 82, 574, 28, TEAL)
        body += '<g transform="translate(950 250) scale(.8)">' + self.signature("opengxp", TEAL, INK) + '</g>'
        body += self.text("Open infrastructure for", 986, 425, 28, TEAL)
        body += self.text("regulated industries.", 986, 468, 28, TEAL)
        body += self.rect(0, 650, 1600, 466, INK)
        body += '<g transform="translate(68 710) scale(1.3)">' + self.signature("pin", MIST, PAPER) + '</g>'
        body += self.text("A calm identity for everyday work.", 82, 946, 34, PAPER)
        body += self.text("Chat. Documents. Applications.", 82, 990, 24, MIST)
        body += self.rect(1010, 710, 300, 300, TEAL, 67)
        body += self.centered_pin(1160, 860, 1.32, PAPER)
        body += self.text("Mac app icon", 1020, 1053, 23, PAPER)
        body += self.text("One shape. Every scale.", 80, 1210, 37, INK)
        for x, size in ((84, 16), (154, 24), (242, 32), (351, 48), (495, 64), (673, 128)):
            body += f'<g transform="translate({x} 1270)">' + self.pin_tile(size) + '</g>'
            body += self.text(str(size), x, 1450, 21, INK)
        body += self.mark(PIN, "#000000", 1030, 1244, 1)
        body += self.rect(1240, 1214, 220, 210, INK, 16)
        body += self.mark(PIN, "#FFFFFF", 1286, 1244, 1)
        body += self.text("Monochrome", 1053, 1471, 23, INK)
        self.save("previews/contact-sheet.svg", 1600, 1560, body, "Pin and OpenGxP brand system")

    def text(self, value, x, baseline, size, color, weight=600):
        glyphs = self.weighted_glyphs(weight)
        paths, cursor, scale = [], x, size / self.units
        for char in value:
            glyph = glyphs[self.cmap[ord(char)]]
            pen = SVGPathPen(glyphs)
            glyph.draw(TransformPen(pen, (scale, 0, 0, -scale, cursor, baseline)))
            paths.append(f'<path d="{pen.getCommands()}"/>')
            cursor += glyph.width * scale
        return f'<g fill="{color}" aria-label="{value}">' + "".join(paths) + "</g>"

    def symbol(self, name, color):
        if name == "pin":
            return self.mark(PIN, color)
        if name == "jig":
            return self.mark(JIG, color)
        return Strata.full(color, {TEAL: MIST, MIST: TEAL}.get(color, color))

    def signature(self, name, mark, color):
        word = WORDS[name]
        return self.symbol(name, mark) + self.text(word, self.wordmark_origin(name), 95, 112, color)

    def wordmark_origin(self, name):
        if name == "pin":
            return 150
        if name == "jig":
            # The Cradle ends at x=104 like the P; match Pin's visible gap with J's sidebearing.
            pin_bearing = self.text_bounds("P", 600)[0] * .112
            return 150 + pin_bearing - self.text_bounds("J", 600)[0] * .112
        # Match Pin's visible gap, including Archivo's different P/O sidebearings.
        pin_bearing = self.text_bounds("P", 600)[0] * .112
        open_bearing = self.text_bounds("O", 600)[0] * .112
        return 118 + (150 + pin_bearing - 104) - open_bearing

    def text_bounds(self, value, weight):
        glyphs = self.weighted_glyphs(weight)
        pen, cursor = BoundsPen(glyphs), 0
        for char in value:
            glyph = glyphs[self.cmap[ord(char)]]
            glyph.draw(TransformPen(pen, (1, 0, 0, 1, cursor, 0)))
            cursor += glyph.width
        return pen.bounds

    def weighted_glyphs(self, weight):
        if weight not in self.fonts:
            font = TTFont(ROOT / "fonts/Archivo-Variable.ttf")
            font = instantiateVariableFont(font, {"wght": weight, "wdth": 100})
            self.fonts[weight] = font.getGlyphSet()
        return self.fonts[weight]

    def centered_pin(self, center_x, center_y, scale, color):
        # Center the visible geometry, including the needle tip.
        return self.mark(PIN, color, center_x - 64 * scale,
                         center_y - 66 * scale, scale)

    def fitted_text(self, value, x, baseline, width, color):
        advance = sum(self.glyphs[self.cmap[ord(c)]].width for c in value)
        return self.text(value, x, baseline, width * self.units / advance, color)

    def width(self, value, size, fixed_pin, padding):
        """Fit the outlined advance; preserve a minimum canvas where useful."""
        advance = sum(self.glyphs[self.cmap[ord(c)]].width for c in value) * size / self.units
        return max(fixed_pin, int(advance + 0.999) + padding)

    @staticmethod
    def mark(path, color, x=0, y=0, scale=1):
        return f'<path transform="translate({x} {y}) scale({scale})" fill="{color}" fill-rule="evenodd" d="{path}"/>'

    @staticmethod
    def rect(x, y, width, height, fill, radius=0):
        return f'<rect x="{x}" y="{y}" width="{width}" height="{height}" rx="{radius}" fill="{fill}"/>'

    @staticmethod
    def save(path, width, height, body, title):
        svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img"><title>{title}</title>{body}</svg>\n'
        (ROOT / path).write_text(svg)


if __name__ == "__main__":
    BrandBuilder().build()
