#!/usr/bin/env python3
"""Generate the original Brand Browser artwork, or verify the checked-in files."""

import argparse
import ast
import math
from pathlib import Path
import struct
from xml.etree import ElementTree
import zlib


BRANDING = (
    Path(__file__).resolve().parents[1] / "overlay/browser/branding/brandbrowser"
)
ICON_SIZES = (16, 22, 24, 32, 48, 64, 128, 256)
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
ARTBOARD = 128
ABOUT_SIZE = 192
SUPERSAMPLE = 4
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
SVG_NS = "http://www.w3.org/2000/svg"

# Rectangle coordinates are x, y, width, height, and corner radius.
FRAME = (
    (6, 6, 116, 116, 26),
    (25, 49, 60, 50, 10),
    (34, 39, 60, 50, 10),
    (43, 29, 60, 50, 10),
)
STANDARD_COLORS = ("#18183d", "#5143df", "#8a79ff", "#6de7ff")
PRIVATE_COLORS = ("#24173f", "#7048d5", "#a27af1", "#dec6ff")


def emblem(private=False):
    colors = PRIVATE_COLORS if private else STANDARD_COLORS
    layers = [(*rect, color) for rect, color in zip(FRAME, colors)]
    if private:
        # Draw the shackle as a rounded ring, then overlay the lock body.
        layers.extend(
            (
                (65, 40, 16, 19, 7, colors[0]),
                (69, 44, 8, 11, 3, colors[-1]),
                (61, 50, 24, 17, 4, colors[0]),
                (71, 55, 4, 7, 2, colors[-1]),
            )
        )
    else:
        layers.extend(
            (
                (55, 42, 36, 6, 3, colors[0]),
                (55, 54, 9, 12, 3, colors[0]),
                (69, 54, 22, 12, 3, "#239dc0"),
            )
        )
    return layers


def render_icon(size, layers):
    """Paint the rounded rectangles at 4x, then average their covered samples."""
    stride = size * SUPERSAMPLE
    scale = stride / ARTBOARD
    canvas = [0] * (stride * stride)
    palette = [bytes(3)]

    for index, (x, y, width, height, radius, color) in enumerate(layers, 1):
        palette.append(bytes.fromhex(color[1:]))
        left, top = x * scale, y * scale
        right, bottom = (x + width) * scale, (y + height) * scale
        radius *= scale

        for row in range(math.ceil(top - 0.5), math.ceil(bottom - 0.5)):
            center = row + 0.5
            corner_y = max(top + radius - center, center - (bottom - radius), 0)
            inset = radius - math.sqrt(max(0, radius * radius - corner_y * corner_y))
            start = math.ceil(left + inset - 0.5)
            stop = math.ceil(right - inset - 0.5)
            base = row * stride
            canvas[base + start : base + stop] = [index] * (stop - start)

    samples_per_pixel = SUPERSAMPLE**2
    pixels = bytearray()
    for y in range(0, stride, SUPERSAMPLE):
        for x in range(0, stride, SUPERSAMPLE):
            red = green = blue = covered = 0
            for row in range(y, y + SUPERSAMPLE):
                start = row * stride + x
                for index in canvas[start : start + SUPERSAMPLE]:
                    if index:
                        r, g, b = palette[index]
                        red += r
                        green += g
                        blue += b
                        covered += 1
            if covered:
                pixels.extend(
                    (
                        (red + covered // 2) // covered,
                        (green + covered // 2) // covered,
                        (blue + covered // 2) // covered,
                        (255 * covered + samples_per_pixel // 2) // samples_per_pixel,
                    )
                )
            else:
                pixels.extend((0, 0, 0, 0))
    return pixels


def png_chunk(kind, body):
    payload = kind + body
    return struct.pack(">I", len(body)) + payload + struct.pack(">I", zlib.crc32(payload))


def png_icon(size, layers):
    pixels = render_icon(size, layers)
    stride = size * 4
    scanlines = b"".join(
        b"\0" + pixels[i : i + stride] for i in range(0, len(pixels), stride)
    )
    header = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    return (
        PNG_SIGNATURE
        + png_chunk(b"IHDR", header)
        + png_chunk(b"IDAT", zlib.compress(scanlines, level=9))
        + png_chunk(b"IEND", b"")
    )


def ico_file(icons):
    directory = bytearray(struct.pack("<HHH", 0, 1, len(ICO_SIZES)))
    offset = len(directory) + 16 * len(ICO_SIZES)
    frames = []
    for size in ICO_SIZES:
        frame = icons[size]
        dimension = size % 256  # A zero dimension represents 256 pixels in ICO entries.
        entry = struct.pack(
            "<BBBBHHII", dimension, dimension, 0, 0, 1, 32, len(frame), offset
        )
        directory.extend(entry)
        frames.append(frame)
        offset += len(frame)
    return bytes(directory) + b"".join(frames)


def svg(width, height, title, body):
    return (
        f'<svg xmlns="{SVG_NS}" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" role="img">\n'
        f"  <title>{title}</title>\n{body}\n</svg>\n"
    ).encode("utf-8")


def logo_svg(layers):
    rectangles = "\n".join(
        f'  <rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{r}" fill="{color}"/>'
        for x, y, w, h, r, color in layers
    )
    return svg(ARTBOARD, ARTBOARD, "Brand Browser", rectangles)


# Hand-drawn letter paths keep the wordmark consistent in image documents.
GLYPHS = {
    "B": (8, "M1 13V1h3.6a3 3 0 0 1 0 6H1m3.6 0a3 3 0 0 1 0 6H1"),
    "r": (6, "M1 13V5m0 3c0-2 2.2-3 4-3"),
    "a": (8, "M7 5v8m0-4c0-2.2-1.2-4-3-4S1 6.8 1 9s1.2 4 3 4 3-1.8 3-4Z"),
    "n": (8, "M1 13V5m0 3c0-1.8 1.5-3 3.2-3C6 5 7 6.2 7 8v5"),
    "d": (8, "M7 1v12m0-4c0-2.2-1.2-4-3-4S1 6.8 1 9s1.2 4 3 4 3-1.8 3-4Z"),
    "o": (8, "M7 9c0 2.2-1.2 4-3 4S1 11.2 1 9s1.2-4 3-4 3 1.8 3 4Z"),
    "w": (11, "m1 5 2.2 8 2.3-5.5L7.8 13 10 5"),
    "s": (8, "M7 6c-.9-.8-1.8-1-3-1-3.6 0-3.7 3.3 0 4s3.6 4 0 4c-1.3 0-2.4-.4-3-1"),
    "e": (8, "M1 9h6c0-2.2-1-4-3-4S1 6.8 1 9s1.2 4 3.4 4c1 0 1.8-.3 2.6-1"),
}


def wordmark_svg():
    paths = []
    x = 4
    for letter in "Brand Browser":
        if letter == " ":
            x += 5
            continue
        width, path = GLYPHS[letter]
        paths.append(f'    <path transform="translate({x} 4)" d="{path}"/>')
        x += width + 2
    return svg(
        x + 2,
        22,
        "Brand Browser",
        """  <style>
    .letters { stroke: #27245b; }
    @media (prefers-color-scheme: dark) { .letters { stroke: #f5f6ff; } }
    @media (forced-colors: active) { .letters { stroke: CanvasText; } }
  </style>
  <g class="letters" fill="none" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
"""
        + "\n".join(paths)
        + "\n  </g>",
    )


def pdf_svg():
    return svg(
        32,
        32,
        "PDF document",
        """  <path fill="#5143df" d="M7 2h12l7 7v19a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z"/>
  <path fill="#6de7ff" d="M19 2v7h7Z"/>
  <path fill="none" stroke="#fff" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"
        d="M9 23v-7h2a1.75 1.75 0 0 1 0 3.5H9m6 3.5v-7h1a2.5 2.5 0 0 1 2.5 2.5v2A2.5 2.5 0 0 1 16 23Zm6 0v-7h3.5m-3.5 3.5h2.5"/>""",
    )


def generated_files():
    layers = emblem()
    private_layers = emblem(private=True)
    icons = {size: png_icon(size, layers) for size in ICON_SIZES}
    wordmark = wordmark_svg()
    files = {f"default{size}.png": icon for size, icon in icons.items()}
    files.update(
        {
            "document.ico": ico_file(icons),
            "content/about.png": icons[128],
            "content/about-logo.png": png_icon(ABOUT_SIZE, layers),
            "content/about-logo@2x.png": png_icon(ABOUT_SIZE * 2, layers),
            "content/about-logo-private.png": png_icon(ABOUT_SIZE, private_layers),
            "content/about-logo-private@2x.png": png_icon(ABOUT_SIZE * 2, private_layers),
            "content/about-logo.svg": logo_svg(layers),
            "content/about-wordmark.svg": wordmark,
            "content/firefox-wordmark.svg": wordmark,
            "content/document_pdf.svg": pdf_svg(),
        }
    )
    return files


def verify_manifests():
    # The Firefox source tree supplies branding-common.mozbuild at overlay time.
    for relative in (
        "moz.build",
        "configure.sh",
        "pref/firefox-branding.js",
        "locales/en-US/brand.ftl",
    ):
        if not (BRANDING / relative).is_file():
            yield f"Missing {relative}"

    for build_file in sorted(BRANDING.rglob("moz.build")):
        for statement in ast.parse(build_file.read_text(encoding="utf-8")).body:
            if not isinstance(statement, ast.AugAssign):
                continue
            if statement.target.id == "DIRS":
                for directory in ast.literal_eval(statement.value):
                    if not (build_file.parent / directory / "moz.build").is_file():
                        yield f"{build_file.name}: missing {directory}/moz.build"
            elif statement.target.id == "JAR_MANIFESTS":
                for name in ast.literal_eval(statement.value):
                    manifest = build_file.parent / name
                    if not manifest.is_file():
                        yield f"{build_file.parent.name}/moz.build: missing {name}"
                        continue
                    yield from verify_jar(manifest)


def verify_jar(manifest):
    for line in manifest.read_text(encoding="utf-8").splitlines():
        if not line.startswith("  "):
            continue
        destination, _, source = line.strip().partition("(")
        if source:
            source = source.rstrip(")")
        else:
            source = Path(destination.strip()).name
        if "*" in source:
            exists = any(path.is_file() for path in manifest.parent.glob(source))
        else:
            exists = (manifest.parent / source).is_file()
        if not exists:
            yield f"{manifest.parent.name}/jar.mn: missing {source}"


def verify(files):
    for relative, expected in files.items():
        path = BRANDING / relative
        if not path.is_file():
            yield f"Missing {relative}"
            continue
        data = path.read_bytes()
        if data != expected:
            yield f"{relative} differs from the generated artwork"
        if path.suffix == ".png":
            if not data.startswith(PNG_SIGNATURE) or data[8:16] != b"\0\0\0\rIHDR":
                yield f"{relative} has an invalid PNG header"
        elif path.suffix == ".svg":
            try:
                if ElementTree.fromstring(data).tag != f"{{{SVG_NS}}}svg":
                    yield f"{relative} is missing an SVG root"
            except ElementTree.ParseError as error:
                yield f"{relative}: {error}"
    yield from verify_manifests()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="Check assets and manifests")
    args = parser.parse_args()
    files = generated_files()
    if args.verify:
        errors = list(verify(files))
        if errors:
            parser.exit(1, "\n".join(errors) + "\n")
        print(f"Verified {len(files)} generated assets and their local build references.")
    else:
        for relative, data in files.items():
            (BRANDING / relative).write_bytes(data)
        print(f"Generated {len(files)} Brand Browser assets.")


if __name__ == "__main__":
    main()
