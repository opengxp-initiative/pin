"""Shared Strata geometry for production and the selected source concept."""


class Strata:
    @staticmethod
    def full(face, layer, density="fine", key="strata"):
        back = Strata.path("M10 64L64 34L118 64L64 94Z", layer)
        mid = Strata.path("M10 48L64 18L118 48L64 78Z M37 48L64 63L91 48L64 33Z", face)
        front = Strata.path("M10 80L64 110L118 80V93L64 123L10 93Z", face)
        step, radius = (4, 1.2) if density == "fine" else (7, 2)
        pattern = f'<pattern id="{key}" width="{step}" height="{step}" patternUnits="userSpaceOnUse"><circle cx="{step/2}" cy="{step/2}" r="{radius}" fill="{face}"/></pattern>'
        screened = mid.replace(f'fill="{face}"', f'fill="url(#{key})"')
        return back + f'<defs>{pattern}</defs>' + screened + front

    @staticmethod
    def small(face, layer):
        # A sparse, pixel-aligned screen keeps the top plane legible at 16px.
        middle = Strata.path("M1 7L8 4L15 7L8 10Z", layer)
        bottom = Strata.path("M1 10L8 13L15 10V12L8 15L1 12Z", face)
        dots = []
        for y, columns in ((2, (7, 8)), (3, (5, 10)), (4, (3, 12)),
                           (5, (1, 14)), (6, (3, 12)), (7, (5, 10)), (8, (7, 8))):
            for x in columns:
                dots.append(f'<rect x="{x}" y="{y}" width="1" height="1" fill="{face}"/>')
        return middle + "".join(dots) + bottom

    @staticmethod
    def path(value, color):
        return f'<path transform="translate(0 0) scale(1)" fill="{color}" fill-rule="evenodd" d="{value}"/>'
