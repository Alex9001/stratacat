#!/usr/bin/env python3
"""Generate Brand Browser by CYBER BRAND artwork from checked-in master images, or verify."""

import argparse
import ast
import io
from pathlib import Path
import struct
from xml.etree import ElementTree

from PIL import Image, ImageDraw

REPO = Path(__file__).resolve().parents[1]
ASSETS = REPO / "assets/branding"
BRANDING = REPO / "overlay/browser/branding/brandbrowser"
ICON_SIZES = (16, 22, 24, 32, 48, 64, 128, 256)
ICO_SIZES = (16, 24, 32, 48, 64, 128, 256)
ABOUT_SIZE = 192
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
SVG_NS = "http://www.w3.org/2000/svg"


def make_squircle_icon(master_path: Path, size: int, rim_rgba: tuple[int, int, int, int], crop_frac: float = 0.09) -> bytes:
    """Crop tightly around the emblem, apply an antialiased rounded squircle mask + subtle glass rim."""
    hi = max(512, size * 4)
    im = Image.open(master_path).convert("RGBA")
    w, h = im.size
    inset_x = int(round(w * crop_frac))
    inset_y = int(round(h * crop_frac))
    im = im.crop((inset_x, inset_y, w - inset_x, h - inset_y))
    im = im.resize((hi, hi), Image.Resampling.LANCZOS)

    # Outer transparent margin (~4%) so icons breathe cleanly in docks, tabs, and file managers.
    pad = max(1, int(round(hi * 0.04)))
    radius = int(round((hi - 2 * pad) * 0.24))
    mask = Image.new("L", (hi, hi), 0)
    mdraw = ImageDraw.Draw(mask)
    mdraw.rounded_rectangle((pad, pad, hi - pad - 1, hi - pad - 1), radius=radius, fill=255)

    out = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    out.paste(im, (0, 0), mask)

    # Subtle luminous glass specular inner rim.
    rim = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    rdraw = ImageDraw.Draw(rim)
    stroke_w = max(2, int(round(hi * 0.012)))
    rdraw.rounded_rectangle(
        (pad + stroke_w // 2, pad + stroke_w // 2, hi - pad - stroke_w // 2 - 1, hi - pad - stroke_w // 2 - 1),
        radius=max(1, radius - stroke_w // 2),
        outline=rim_rgba,
        width=stroke_w,
    )
    out = Image.alpha_composite(out, rim)
    if hi != size:
        out = out.resize((size, size), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    out.save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def ico_file(icons: dict[int, bytes]) -> bytes:
    directory = bytearray(struct.pack("<HHH", 0, 1, len(ICO_SIZES)))
    offset = len(directory) + 16 * len(ICO_SIZES)
    frames = []
    for size in ICO_SIZES:
        frame = icons[size]
        dimension = size % 256  # 0 represents 256px in ICO headers.
        entry = struct.pack(
            "<BBBBHHII", dimension, dimension, 0, 0, 1, 32, len(frame), offset
        )
        directory.extend(entry)
        frames.append(frame)
        offset += len(frame)
    return bytes(directory) + b"".join(frames)


def logo_svg() -> bytes:
    """Scalable vector companion matching the 3D violet/magenta/cyan interlocking 'BB' prism emblem."""
    return (
        f'<svg xmlns="{SVG_NS}" width="128" height="128" viewBox="0 0 128 128" role="img">\n'
        "  <title>Brand Browser by CYBER BRAND</title>\n"
        "  <defs>\n"
        '    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#171235"/>\n'
        '      <stop offset="100%" stop-color="#0a0818"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#2ee6ff" stop-opacity="0.72"/>\n'
        '      <stop offset="50%" stop-color="#7c5cff" stop-opacity="0.52"/>\n'
        '      <stop offset="100%" stop-color="#ff3d9a" stop-opacity="0.72"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="backB" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#a884ff"/>\n'
        '      <stop offset="55%" stop-color="#7c5cff"/>\n'
        '      <stop offset="100%" stop-color="#4e29d4"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="frontB" x1="0" y1="1" x2="1" y2="0">\n'
        '      <stop offset="0%" stop-color="#ff2e93"/>\n'
        '      <stop offset="48%" stop-color="#f266c8"/>\n'
        '      <stop offset="100%" stop-color="#4ef0ff"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="frontEdge" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.75"/>\n'
        '      <stop offset="100%" stop-color="#2ee6ff" stop-opacity="0.55"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        '  <rect x="6" y="6" width="116" height="116" rx="28" fill="url(#bg)" stroke="url(#rim)" stroke-width="2.5"/>\n'
        '  <path fill="url(#backB)" fill-rule="evenodd" d="M26 28c0-2.8 2.2-5 5-5h23c10.5 0 17 5.5 17 13.8 0 5.4-2.8 9.4-7.4 11.4 5.8 1.9 9.4 6.6 9.4 13.2 0 9.6-7.2 15.6-18.2 15.6H31c-2.8 0-5-2.2-5-5V28Zm14 8v10h11.5c3.8 0 6-1.8 6-5s-2.2-5-6-5H40Zm0 20v11h13c4.2 0 6.5-2 6.5-5.5S57.2 56 53 56H40Z"/>\n'
        '  <path fill="url(#frontB)" fill-opacity="0.95" stroke="url(#frontEdge)" stroke-width="1.6" fill-rule="evenodd" d="M54 44c0-2.8 2.2-5 5-5h23c10.5 0 17 5.6 17 14 0 5.4-2.8 9.5-7.4 11.5 5.8 2 9.4 6.7 9.4 13.4 0 9.8-7.2 16.1-18.2 16.1H59c-2.8 0-5-2.2-5-5V44Zm14 8v10.5h11.5c3.8 0 6-1.9 6-5.2s-2.2-5.3-6-5.3H68Zm0 20.5V84h13c4.2 0 6.5-2.1 6.5-5.8s-2.3-5.7-6.5-5.7H68Z"/>\n'
        "</svg>\n"
    ).encode("utf-8")


def wordmark_svg() -> bytes:
    """Editorial CYBER BRAND wordmark for About Brand Browser (light, dark, and high-contrast)."""
    return (
        f'<svg xmlns="{SVG_NS}" width="288" height="60" viewBox="0 0 288 60" role="img">\n'
        "  <title>Brand Browser — CYBER BRAND</title>\n"
        "  <defs>\n"
        '    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">\n'
        '      <stop offset="0%" stop-color="#7c5cff"/>\n'
        '      <stop offset="52%" stop-color="#ff3d9a"/>\n'
        '      <stop offset="100%" stop-color="#2ee6ff"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        "  <style>\n"
        "    .title { fill: #15122b; fill: context-fill; font: 800 25px/1 'Inter', 'Cantarell', 'Noto Sans', system-ui, sans-serif; letter-spacing: -0.02em; }\n"
        "    .sub { fill: #5c4eb8; fill: context-fill; fill-opacity: 0.76; font: 700 10.5px/1 'Inter', 'Cantarell', 'Noto Sans', system-ui, sans-serif; letter-spacing: 0.22em; }\n"
        "    @media (prefers-color-scheme: dark) {\n"
        "      .title { fill: #f7f6ff; fill: context-fill; }\n"
        "      .sub { fill: #9ad8ff; fill: context-fill; fill-opacity: 0.78; }\n"
        "    }\n"
        "    @media (forced-colors: active) {\n"
        "      .title, .sub { fill: CanvasText; fill-opacity: 1; }\n"
        "    }\n"
        "  </style>\n"
        '  <text class="title" x="0" y="26">Brand Browser</text>\n'
        '  <rect x="0" y="34" width="66" height="3" rx="1.5" fill="url(#accent)"/>\n'
        '  <text class="sub" x="0" y="52">BY CYBER BRAND</text>\n'
        "</svg>\n"
    ).encode("utf-8")


def pdf_svg() -> bytes:
    return (
        f'<svg xmlns="{SVG_NS}" width="32" height="32" viewBox="0 0 32 32" role="img">\n'
        "  <title>Brand Browser PDF Document</title>\n"
        "  <defs>\n"
        '    <linearGradient id="docbg" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#7c5cff"/>\n'
        '      <stop offset="100%" stop-color="#271c68"/>\n'
        "    </linearGradient>\n"
        '    <linearGradient id="fold" x1="0" y1="0" x2="1" y2="1">\n'
        '      <stop offset="0%" stop-color="#2ee6ff"/>\n'
        '      <stop offset="100%" stop-color="#ff3d9a"/>\n'
        "    </linearGradient>\n"
        "  </defs>\n"
        '  <path fill="url(#docbg)" d="M7 2h12l7 7v19a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2Z"/>\n'
        '  <path fill="url(#fold)" d="M19 2v7h7Z"/>\n'
        '  <path fill="none" stroke="#ffffff" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"\n'
        '        d="M9 23v-7h2a1.75 1.75 0 0 1 0 3.5H9m6 3.5v-7h1a2.5 2.5 0 0 1 2.5 2.5v2A2.5 2.5 0 0 1 16 23Zm6 0v-7h3.5m-3.5 3.5h2.5"/>\n'
        "</svg>\n"
    ).encode("utf-8")


def generated_files() -> dict[str, bytes]:
    main_master = ASSETS / "logo-main-master.jpg"
    priv_master = ASSETS / "logo-private-master.jpg"
    main_rim = (124, 198, 255, 115)
    priv_rim = (212, 138, 255, 120)

    icons = {size: make_squircle_icon(main_master, size, main_rim) for size in ICON_SIZES}
    wordmark = wordmark_svg()
    files = {f"default{size}.png": icon for size, icon in icons.items()}
    files.update(
        {
            "document.ico": ico_file(icons),
            "content/about.png": icons[128],
            "content/about-logo.png": make_squircle_icon(main_master, ABOUT_SIZE, main_rim),
            "content/about-logo@2x.png": make_squircle_icon(main_master, ABOUT_SIZE * 2, main_rim),
            "content/about-logo-private.png": make_squircle_icon(priv_master, ABOUT_SIZE, priv_rim),
            "content/about-logo-private@2x.png": make_squircle_icon(priv_master, ABOUT_SIZE * 2, priv_rim),
            "content/about-logo.svg": logo_svg(),
            "content/about-wordmark.svg": wordmark,
            "content/firefox-wordmark.svg": wordmark,
            "content/document_pdf.svg": pdf_svg(),
        }
    )
    return files


def verify_manifests():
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
