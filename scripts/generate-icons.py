#!/usr/bin/env python3
"""Generate Stratacat by CYBER FRACTURE artwork from checked-in master images, or verify."""

import argparse
import ast
import io
from pathlib import Path
from random import Random
import struct
from xml.etree import ElementTree

from PIL import Image, ImageDraw, ImageFilter, ImageOps

REPO = Path(__file__).resolve().parents[1]
ASSETS = REPO / "assets/branding"
BRANDING = REPO / "overlay/browser/branding/stratacat"
ICON_SIZES = (16, 22, 24, 32, 48, 64, 128, 256)
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
ICNS_CHUNKS = ((b"ic07", 128), (b"ic08", 256), (b"ic09", 512), (b"ic10", 1024))
ABOUT_SIZE = 192
NIGHT = (14, 16, 28)
STARLIGHT = (167, 222, 250)
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
SVG_NS = "http://www.w3.org/2000/svg"


def make_cosmic_cat_icon(
    master_path: Path,
    size: int,
    rim_rgba: tuple[int, int, int, int],
    crop_frac: float = 0.268,
) -> bytes:
    """Crop tightly to the cosmic-cat artwork, frame cleanly, and downsample with Lanczos."""
    hi = max(512, size * 4)
    im = Image.open(master_path).convert("RGBA")
    w, h = im.size
    inset_x = int(round(w * crop_frac))
    inset_y = int(round(h * crop_frac))
    im = im.crop((inset_x, inset_y, w - inset_x, h - inset_y))
    im = im.resize((hi, hi), Image.Resampling.LANCZOS)

    # Subtle outer breathing margin (~4%) with crisp architectural corners.
    pad = max(1, int(round(hi * 0.04)))
    radius = max(1, int(round((hi - 2 * pad) * 0.08)))
    mask = Image.new("L", (hi, hi), 0)
    mdraw = ImageDraw.Draw(mask)
    mdraw.rounded_rectangle((pad, pad, hi - pad - 1, hi - pad - 1), radius=radius, fill=255)

    out = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)

    # Subtle cosmic starlight inner border.
    rim = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    rdraw = ImageDraw.Draw(rim)
    stroke_w = max(2, int(round(hi * 0.014)))
    rdraw.rounded_rectangle(
        (pad + stroke_w // 2, pad + stroke_w // 2, hi - pad - stroke_w // 2 - 1, hi - pad - stroke_w // 2 - 1),
        radius=max(1, radius - stroke_w // 2),
        outline=rim_rgba,
        width=stroke_w,
    )
    out = Image.alpha_composite(out, rim)
    if hi != size:
        out = out.resize((size, size), Image.Resampling.LANCZOS)

    return image_bytes(out, optimize=True)


def image_bytes(image: Image.Image, format: str = "PNG", **options) -> bytes:
    out = io.BytesIO()
    image.save(out, format=format, **options)
    return out.getvalue()


def ico_file(icons: dict[int, bytes], sizes: tuple[int, ...] = ICO_SIZES) -> bytes:
    directory = bytearray(struct.pack("<HHH", 0, 1, len(sizes)))
    offset = len(directory) + 16 * len(sizes)
    frames = []
    for size in sizes:
        frame = icons[size]
        dimension = size % 256  # 0 represents 256px in ICO headers.
        entry = struct.pack(
            "<BBBBHHII", dimension, dimension, 0, 0, 1, 32, len(frame), offset
        )
        directory.extend(entry)
        frames.append(frame)
        offset += len(frame)
    return bytes(directory) + b"".join(frames)


def icns_file(icons: dict[int, bytes]) -> bytes:
    chunks = []
    for kind, size in ICNS_CHUNKS:
        png = icons[size]
        chunks.append(struct.pack(">4sI", kind, 8 + len(png)) + png)
    payload = b"".join(chunks)
    return struct.pack(">4sI", b"icns", 8 + len(payload)) + payload


def cosmic_background(
    size: tuple[int, int], glow_at: tuple[float, float]
) -> Image.Image:
    """Paint a dark nebula with subtle fracture lines and seeded starlight."""
    width, height = size
    glow = Image.new("L", (160, 100))
    x, y = (int(glow_at[0] * glow.width), int(glow_at[1] * glow.height))
    ImageDraw.Draw(glow).ellipse((x - 27, y - 20, x + 27, y + 20), fill=200)
    glow = glow.filter(ImageFilter.GaussianBlur(16)).resize(size, Image.Resampling.BICUBIC)
    image = ImageOps.colorize(glow, black=NIGHT, white=(37, 58, 102))
    draw = ImageDraw.Draw(image)

    def point(x, y):
        return round(x * (width - 1)), round(y * (height - 1))

    draw.line([point(0, .84), point(.21, .76), point(.32, .84), point(.64, .73),
               point(.79, .81), point(1, .69)], fill=(35, 46, 70))
    draw.line([point(0, .91), point(.21, .76), point(.27, .81), point(.32, .84),
               point(.54, .88), point(.79, .81), point(.93, .87), point(1, .79)],
              fill=(28, 36, 57))
    random = Random(924)
    for _ in range(max(12, width * height // 6500)):
        x, y = point(random.random(), random.random())
        strength = random.randrange(25, 145)
        draw.point((x, y), fill=(strength // 2, strength * 3 // 4, strength))
    return image


def place_icon(image: Image.Image, icon: bytes, size: int, center: tuple[int, int]):
    with Image.open(io.BytesIO(icon)) as source:
        emblem = source.resize((size, size), Image.Resampling.LANCZOS)
    origin = (center[0] - size // 2, center[1] - size // 2)
    if image.mode == "RGBA":
        image.alpha_composite(emblem, origin)
    else:
        image.paste(emblem, origin, emblem)


def file_icon(icon: bytes, size: int, kind: str) -> bytes:
    """Frame the emblem as a document, PDF, or installer volume."""
    canvas = 256
    image = Image.new("RGBA", (canvas, canvas))
    draw = ImageDraw.Draw(image)
    if kind == "disk":
        draw.polygon([(46, 46), (210, 46), (239, 172), (17, 172)], fill=(46, 59, 88))
        draw.rounded_rectangle((17, 151, 239, 213), radius=18, fill=NIGHT,
                               outline=STARLIGHT, width=4)
        draw.ellipse((193, 176, 205, 188), fill=STARLIGHT)
        place_icon(image, icon, 105, (128, 104))
    else:
        page = [(47, 18), (157, 18), (209, 70), (209, 237), (47, 237)]
        draw.polygon(page, fill=(30, 36, 62), outline=STARLIGHT, width=4)
        draw.polygon([(157, 18), (209, 70), (157, 70)], fill=(106, 149, 184))
        place_icon(image, icon, 126, (128, 135))
        if kind == "pdf":
            draw.rounded_rectangle((59, 183, 197, 225), radius=9, fill=(115, 43, 78))
            for stroke in (
                [(98, 214), (98, 194), (110, 194), (110, 204), (98, 204)],
                [(120, 214), (120, 194), (128, 194), (134, 200), (134, 208), (128, 214), (120, 214)],
                [(145, 214), (145, 194), (159, 194)],
                [(145, 204), (156, 204)],
            ):
                draw.line(stroke, fill="white", width=4, joint="curve")
    image = image.resize((size, size), Image.Resampling.LANCZOS)
    return image_bytes(image, optimize=True)


def installer_artwork(icon: bytes) -> dict[str, bytes]:
    header = cosmic_background((150, 57), (.77, .5))
    header_rtl = ImageOps.mirror(header)
    place_icon(header, icon, 49, (119, 28))
    place_icon(header_rtl, icon, 49, (30, 28))
    watermark = cosmic_background((164, 314), (.5, .29))
    place_icon(watermark, icon, 120, (82, 92))

    # Keep the drag arrow aligned to the icon positions in the supplied dsstore.
    dmg = cosmic_background((1440, 880), (.29, .41))
    draw = ImageDraw.Draw(dmg)
    draw.line([(594, 388), (738, 388)], fill=STARLIGHT, width=8)
    draw.line([(711, 362), (738, 388), (711, 414)], fill=STARLIGHT, width=8, joint="curve")
    draw.rounded_rectangle((329, 524, 507, 568), radius=22, fill=(217, 232, 250))

    stub = cosmic_background((1344, 822), (.86, .79))
    place_icon(stub, icon, 120, (1156, 648))
    return {
        "wizHeader.bmp": image_bytes(header, "BMP"),
        "wizHeaderRTL.bmp": image_bytes(header_rtl, "BMP"),
        "wizWatermark.bmp": image_bytes(watermark, "BMP"),
        "background.png": image_bytes(dmg, optimize=True),
        "stubinstaller/bgstub.jpg": image_bytes(stub, "JPEG", quality=88, optimize=True, dpi=(144, 144)),
    }


def logo_svg() -> bytes:
    """Scalable cosmic-cat emblem for Stratacat by CYBER FRACTURE."""
    return (
        f'<svg xmlns="{SVG_NS}" width="128" height="128" viewBox="0 0 128 128" role="img">\n'
        "  <title>Stratacat by CYBER FRACTURE</title>\n"
        "  <defs>\n"
        '    <radialGradient id="cosmos" cx="35%" cy="28%" r="78%">\n'
        '      <stop offset="0%" stop-color="#1e2445"/>\n'
        '      <stop offset="55%" stop-color="#111326"/>\n'
        '      <stop offset="100%" stop-color="#0a0b14"/>\n'
        "    </radialGradient>\n"
        '    <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#b8e8ff" stop-opacity="0.62"/>\n'
        '      <stop offset="100%" stop-color="#6e7fa8" stop-opacity="0.45"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="eyes" x1="0" y1="0" x2="0" y2="1">\n'
        '      <stop offset="0%" stop-color="#f2fdff"/>\n'
        '      <stop offset="100%" stop-color="#8ce6ff"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        '  <rect x="6" y="6" width="116" height="116" rx="10" fill="url(#cosmos)" stroke="url(#rim)" stroke-width="2"/>\n'
        '  <g fill="#e6f2ff" fill-opacity="0.7">\n'
        '    <circle cx="24" cy="24" r="1.2"/>\n'
        '    <circle cx="104" cy="28" r="1.1"/>\n'
        '    <circle cx="96" cy="98" r="1.0"/>\n'
        '    <circle cx="28" cy="102" r="1.1"/>\n'
        '    <circle cx="64" cy="18" r="0.9"/>\n'
        '    <circle cx="108" cy="64" r="0.9"/>\n'
        '    <circle cx="20" cy="66" r="0.9"/>\n'
        "  </g>\n"
        '  <path fill="none" stroke="#e8edf7" stroke-width="3.2" stroke-linejoin="round" stroke-linecap="round"\n'
        '        d="M34 55 L31 28 L51 42 Q64 38 77 42 L97 28 L94 55 L99 71 L86 89 L72 96 Q64 99 56 96 L42 89 L29 71 Z"/>\n'
        '  <path fill="none" stroke="#b9c6de" stroke-width="1.6" stroke-linejoin="round" d="M36 46 L35 34 L46 42 M92 46 L93 34 L82 42"/>\n'
        '  <path fill="url(#eyes)" d="M40 62 Q49 56 57 64 Q49 71 40 62 Z M88 62 Q79 56 71 64 Q79 71 88 62 Z"/>\n'
        '  <path fill="#dce6f5" d="M59 74 L69 74 L64 79 Z"/>\n'
        '  <path fill="none" stroke="#dce6f5" stroke-width="2" stroke-linecap="round" d="M64 79 V83 M57 85 Q64 82 71 85"/>\n'
        '  <g stroke="#d5dff0" stroke-width="2" stroke-linecap="round" fill="none">\n'
        '    <path d="M50 77 L24 73 M49 82 L23 82 M51 87 L27 92"/>\n'
        '    <path d="M78 77 L104 73 M79 82 L105 82 M77 87 L101 92"/>\n'
        "  </g>\n"
        "</svg>\n"
    ).encode("utf-8")


def wordmark_svg() -> bytes:
    """Editorial Stratacat wordmark for About Stratacat (light, dark, and high-contrast)."""
    return (
        f'<svg xmlns="{SVG_NS}" width="288" height="60" viewBox="0 0 288 60" role="img">\n'
        "  <title>Stratacat — CYBER FRACTURE</title>\n"
        "  <defs>\n"
        '    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">\n'
        '      <stop offset="0%" stop-color="#8ce6ff"/>\n'
        '      <stop offset="55%" stop-color="#9aa8d6"/>\n'
        '      <stop offset="100%" stop-color="#6b78a8"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        "  <style>\n"
        "    .title { fill: #121524; fill: context-fill; font: 800 26px/1 'Inter', 'Cantarell', 'Noto Sans', system-ui, sans-serif; letter-spacing: -0.02em; }\n"
        "    .sub { fill: #4a577a; fill: context-fill; fill-opacity: 0.82; font: 700 10.5px/1 'Inter', 'Cantarell', 'Noto Sans', system-ui, sans-serif; letter-spacing: 0.22em; }\n"
        "    @media (prefers-color-scheme: dark) {\n"
        "      .title { fill: #f2f5ff; fill: context-fill; }\n"
        "      .sub { fill: #a4d9f5; fill: context-fill; fill-opacity: 0.84; }\n"
        "    }\n"
        "    @media (forced-colors: active) {\n"
        "      .title, .sub { fill: CanvasText; fill-opacity: 1; }\n"
        "    }\n"
        "  </style>\n"
        '  <text class="title" x="0" y="26">Stratacat</text>\n'
        '  <rect x="0" y="34" width="72" height="2.5" fill="url(#accent)"/>\n'
        '  <text class="sub" x="0" y="52">BY CYBER FRACTURE</text>\n'
        "</svg>\n"
    ).encode("utf-8")


def pdf_svg() -> bytes:
    return (
        f'<svg xmlns="{SVG_NS}" width="32" height="32" viewBox="0 0 32 32" role="img">\n'
        "  <title>Stratacat PDF Document</title>\n"
        "  <defs>\n"
        '    <linearGradient id="docbg" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#222a4a"/>\n'
        '      <stop offset="100%" stop-color="#0d101d"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="fold" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#a8e8ff"/>\n'
        '      <stop offset="100%" stop-color="#5d72a6"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        '  <path fill="url(#docbg)" d="M5 2h14l8 8v20H5V2Z"/>\n'
        '  <path fill="url(#fold)" d="M19 2v8h8Z"/>\n'
        '  <path fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"\n'
        '        d="M9 23v-7h2a1.75 1.75 0 0 1 0 3.5H9m6 3.5v-7h1a2.5 2.5 0 0 1 2.5 2.5v2A2.5 2.5 0 0 1 16 23Zm6 0v-7h3.5m-3.5 3.5h2.5"/>\n'
        "</svg>\n"
    ).encode("utf-8")


def generated_files() -> dict[str, bytes]:
    main_master = ASSETS / "logo-main-master.jpg"
    priv_master = ASSETS / "logo-private-master.jpg"
    main_rim = (180, 224, 255, 115)
    priv_rim = (196, 174, 255, 120)

    windows_sizes = (16, 32, 48, 256)
    visual_sizes = (70, 150)
    icons = {size: make_cosmic_cat_icon(main_master, size, main_rim) for size in ICON_SIZES}
    private = {
        size: make_cosmic_cat_icon(priv_master, size, priv_rim, crop_frac=0.285)
        for size in (*windows_sizes, *visual_sizes, ABOUT_SIZE, ABOUT_SIZE * 2)
    }
    mac_icons = {
        size: icons[size] if size in icons else make_cosmic_cat_icon(main_master, size, main_rim)
        for _, size in ICNS_CHUNKS
    }
    wordmark = wordmark_svg()
    files = {f"default{size}.png": icon for size, icon in icons.items()}
    files.update(
        {
            "firefox.ico": ico_file(icons, windows_sizes),
            "firefox64.ico": ico_file(icons, (16, 32, 48, 64)),
            "document.ico": ico_file(icons),
            "document_pdf.ico": ico_file({
                size: file_icon(icons[128], size, "pdf") for size in windows_sizes
            }, windows_sizes),
            "newwindow.ico": ico_file(icons, (16, 32)),
            "newtab.ico": ico_file(icons, (16, 32)),
            "pbmode.ico": ico_file(private, windows_sizes),
            "firefox.icns": icns_file(mac_icons),
            "document.icns": icns_file({
                size: file_icon(mac_icons[size], size, "document") for _, size in ICNS_CHUNKS
            }),
            "disk.icns": icns_file({
                size: file_icon(mac_icons[size], size, "disk") for _, size in ICNS_CHUNKS
            }),
            "content/about.png": icons[128],
            "content/about-logo.png": make_cosmic_cat_icon(main_master, ABOUT_SIZE, main_rim),
            "content/about-logo@2x.png": make_cosmic_cat_icon(main_master, ABOUT_SIZE * 2, main_rim),
            "content/about-logo-private.png": private[ABOUT_SIZE],
            "content/about-logo-private@2x.png": private[ABOUT_SIZE * 2],
            "content/about-logo.svg": logo_svg(),
            "content/about-wordmark.svg": wordmark,
            "content/firefox-wordmark.svg": wordmark,
            "content/document_pdf.svg": pdf_svg(),
        }
    )
    for size in visual_sizes:
        files[f"VisualElements_{size}.png"] = make_cosmic_cat_icon(main_master, size, main_rim)
        files[f"PrivateBrowsing_{size}.png"] = private[size]
    files.update(installer_artwork(icons[128]))
    return files


def verify_manifests():
    for relative in (
        "moz.build",
        "configure.sh",
        "pref/firefox-branding.js",
        "locales/en-US/brand.ftl",
        "Assets.car",
        "dsstore",
        "branding.nsi",
        "firefox.VisualElementsManifest.xml",
        "private_browsing.VisualElementsManifest.xml",
        "stubinstaller/installing_page.css",
        "stubinstaller/profile_cleanup_page.css",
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


def verify_jar(manifest: Path):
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


def verify(files: dict[str, bytes]):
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
        elif path.suffix in {".ico", ".icns", ".bmp", ".jpg"}:
            format = "JPEG" if path.suffix == ".jpg" else path.suffix[1:].upper()
            try:
                with Image.open(io.BytesIO(data), formats=[format]) as image:
                    image.verify()
            except (OSError, SyntaxError, ValueError) as error:
                yield f"{relative}: {error}"
            if format == "BMP" and data[28:30] != b"\x18\0":
                yield f"{relative} must be a 24-bit BMP"
        elif path.suffix == ".svg":
            try:
                if ElementTree.fromstring(data).tag != f"{{{SVG_NS}}}svg":
                    yield f"{relative} is missing an SVG root"
            except ElementTree.ParseError as error:
                yield f"{relative}: {error}"
    yield from verify_manifests()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", "--verify", action="store_true", help="Check assets and manifests")
    args = parser.parse_args()
    files = generated_files()
    if args.check:
        errors = list(verify(files))
        if errors:
            parser.exit(1, "\n".join(errors) + "\n")
        print(f"Verified {len(files)} generated assets and their local build references.")
    else:
        for relative, data in files.items():
            path = BRANDING / relative
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        print(f"Generated {len(files)} Stratacat assets.")


if __name__ == "__main__":
    main()
