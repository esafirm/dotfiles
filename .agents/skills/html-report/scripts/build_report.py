"""Wraps report body HTML into the report template.

Usage:
  python3 -I build_report.py --title "Title" --content body.html --out report.html
  python3 -I build_report.py --from old-report.html --out report.html   # re-wrap an existing report's <main>

The template adds the side contents, theme switch, reader mode, table wrapping and back-to-top.

BandLab Sans is inlined as base64 so the report stays a single file that works offline. The CDN sends no CORS
headers, so linking the font from a local file would fail. The two weights are fetched once from their versioned,
immutable CDN path and cached in ~/.cache/html-report. Without network or with --no-font, the page uses the
system sans instead.
"""
import argparse
import base64
import html
import pathlib
import re
import sys
import urllib.request

TEMPLATE = pathlib.Path(__file__).resolve().parent.parent / "assets" / "report-template.html"
FONT_VERSION = "5.0.5"
FONT_BASE = f"https://assets.bandlab.com/fonts/bandlab-sans/v{FONT_VERSION}/"
FONT_FILES = {400: "BandLabSans-Book.woff2", 500: "BandLabSans-Medium.woff2"}
FONT_CACHE = pathlib.Path.home() / ".cache" / "html-report" / f"bandlab-sans-{FONT_VERSION}"


def font_bytes(name):
    cached = FONT_CACHE / name
    if cached.exists():
        return cached.read_bytes()
    with urllib.request.urlopen(FONT_BASE + name, timeout=15) as response:
        data = response.read()
    if data[:4] != b"wOF2":
        raise ValueError(f"{name} is not a woff2 file")
    FONT_CACHE.mkdir(parents=True, exist_ok=True)
    cached.write_bytes(data)
    return data


def font_face():
    rules = []
    try:
        for weight, name in FONT_FILES.items():
            data = base64.b64encode(font_bytes(name)).decode("ascii")
            rules.append(
                f"@font-face {{ font-family: 'BandLab Sans'; font-style: normal; font-weight: {weight};"
                f" font-display: swap; src: url(data:font/woff2;base64,{data}) format('woff2'); }}"
            )
    except Exception as e:  # Offline or the CDN moved: the system sans still renders the report.
        print(f"BandLab Sans not inlined ({e}); the report uses the system sans", file=sys.stderr)
        return ""
    return "<style>\n" + "\n".join(rules) + "\n</style>"


def extract_main(page):
    m = re.search(r"<main[^>]*>(.*)</main>", page, flags=re.S)
    if not m:
        sys.exit("No <main> element in the source report")
    return m.group(1).strip("\n")


def extract_title(page):
    m = re.search(r"<title>(.*?)</title>", page, flags=re.S)
    return html.unescape(m.group(1).strip()) if m else "Report"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--title")
    parser.add_argument("--content", help="file with the HTML that goes inside <main>")
    parser.add_argument("--from", dest="source", help="existing report whose <main> content is re-wrapped")
    parser.add_argument("--template", default=str(TEMPLATE))
    parser.add_argument("--no-font", action="store_true", help="skip inlining BandLab Sans (about 100 KB)")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    if args.source:
        page = pathlib.Path(args.source).read_text()
        content = extract_main(page)
        title = args.title or extract_title(page)
    elif args.content:
        content = pathlib.Path(args.content).read_text()
        title = args.title or "Report"
    else:
        sys.exit("Pass --content or --from")

    template = pathlib.Path(args.template).read_text()
    out = (
        template.replace("{{FONT_FACE}}", "" if args.no_font else font_face())
        .replace("{{TITLE}}", html.escape(title))
        .replace("{{CONTENT}}", content)
    )
    pathlib.Path(args.out).write_text(out)
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
