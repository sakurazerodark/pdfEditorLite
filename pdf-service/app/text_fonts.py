from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import fitz


STANDARD_FONTS = {
    "helvetica": "helv", "helveticabold": "hebo",
    "helveticaoblique": "heit", "helveticaboldoblique": "hebi",
    "courier": "cour", "courierbold": "cobo",
    "courieroblique": "coit", "courierboldoblique": "cobi",
    "timesroman": "tiro", "timesbold": "tibo",
    "timesitalic": "tiit", "timesbolditalic": "tibi",
}

BUILTIN_FAMILY_FONTS = {
    "couriernew": "cour", "couriernewbold": "cobo",
    "couriernewitalic": "coit", "couriernewbolditalic": "cobi",
    "arial": "helv", "arialbold": "hebo",
    "arialitalic": "heit", "arialbolditalic": "hebi",
    "timesnewroman": "tiro", "timesnewromanbold": "tibo",
    "timesnewromanitalic": "tiit", "timesnewromanbolditalic": "tibi",
}

SYSTEM_FONTS = {
    "couriernewpsmt": "cour.ttf", "couriernewpsboldmt": "courbd.ttf",
    "couriernewpsitalicmt": "couri.ttf", "couriernewpsbolditalicmt": "courbi.ttf",
    "arialmt": "arial.ttf", "arialboldmt": "arialbd.ttf",
    "arialitalicmt": "ariali.ttf", "arialbolditalicmt": "arialbi.ttf",
    "timesnewromanpsmt": "times.ttf", "timesnewromanpsboldmt": "timesbd.ttf",
    "timesnewromanpsitalicmt": "timesi.ttf", "timesnewromanpsbolditalicmt": "timesbi.ttf",
}

FONT_METRICS_VERSION = "pdf-font-metrics-v1"

_PREVIEW_FAMILIES = {
    "helv": "Helvetica, Arial, sans-serif",
    "hebo": "Helvetica, Arial, sans-serif",
    "heit": "Helvetica, Arial, sans-serif",
    "hebi": "Helvetica, Arial, sans-serif",
    "cour": "Courier New, Courier, monospace",
    "cobo": "Courier New, Courier, monospace",
    "coit": "Courier New, Courier, monospace",
    "cobi": "Courier New, Courier, monospace",
    "tiro": "Times New Roman, Times, serif",
    "tibo": "Times New Roman, Times, serif",
    "tiit": "Times New Roman, Times, serif",
    "tibi": "Times New Roman, Times, serif",
    "cjk": "sans-serif",
}


def normalized_font_name(name: str) -> str:
    return re.sub(r"[\s_-]", "", re.sub(r"^[A-Z]{6}\+", "", name)).lower()


def font_family_key(name: str | None) -> str:
    normalized = normalized_font_name(name or "")
    for suffix in ("psmt", "regular", "roman", "mt"):
        if normalized.endswith(suffix):
            normalized = normalized[:-len(suffix)]
            break
    return normalized


def font_profile_for_source(
    source_name: str | None,
    *,
    backend_font: str | None = None,
    source: str | None = None,
) -> dict[str, str]:
    normalized = normalized_font_name(source_name or "")
    backend = str(backend_font or STANDARD_FONTS.get(normalized) or BUILTIN_FAMILY_FONTS.get(font_family_key(source_name)) or source_name or "unknown")
    backend_key = normalized_font_name(backend)
    backend_alias = STANDARD_FONTS.get(backend_key) or BUILTIN_FAMILY_FONTS.get(font_family_key(backend))
    source_alias = STANDARD_FONTS.get(normalized) or BUILTIN_FAMILY_FONTS.get(font_family_key(source_name))
    preview_family = _PREVIEW_FAMILIES.get(backend_key) or _PREVIEW_FAMILIES.get(backend_alias or "")
    if preview_family is None:
        preview_family = _PREVIEW_FAMILIES.get(normalized) or _PREVIEW_FAMILIES.get(source_alias or "")
    if preview_family is None:
        preview_family = f"{source_name}, sans-serif" if source_name else "sans-serif"
    profile_source = source or ("standard" if backend_alias or source_alias else "source")
    family_key = font_family_key(source_name) or backend_key or "unknown"
    profile_id = f"pdf-{profile_source}-{family_key}-{FONT_METRICS_VERSION}"
    return {
        "profileId": profile_id,
        "source": profile_source,
        "backendFont": backend,
        "previewFamily": preview_family,
        "metricsVersion": FONT_METRICS_VERSION,
    }


def unused_font_name(resources: list[tuple]) -> str:
    used_names = {item[4] for item in resources}
    suffix = 0
    name = f"PdfTextEdit{suffix}"
    while name in used_names:
        suffix += 1
        name = f"PdfTextEdit{suffix}"
    return name


def has_visible_glyphs(font: fitz.Font, buffer: bytes, text: str, glyph_bounds: dict[str, fitz.Rect]) -> bool:
    if not all(font.has_glyph(ord(character), fallback=False) for character in text):
        return False
    characters_by_glyph = {}
    for character in set(text):
        glyph_id = font.has_glyph(ord(character), fallback=False)
        if glyph_id > 65535 or (glyph_id in characters_by_glyph and characters_by_glyph[glyph_id] != character):
            return False
        characters_by_glyph[glyph_id] = character
    characters = sorted({character for character in text if not character.isspace()})
    if len(characters) > 256:
        return False
    bounds = font.bbox
    if bounds.x0 * 12 + 16 < 2 or bounds.x1 * 12 + 16 > 62 or 44 - bounds.y1 * 12 < 2 or 44 - bounds.y0 * 12 > 62:
        return False
    with fitz.open() as probe:
        for offset in range(0, len(characters), 64):
            chunk = characters[offset:offset + 64]
            page = probe.new_page(width=512, height=512)
            page.insert_font(fontname="GlyphProbe", fontbuffer=buffer)
            for index, character in enumerate(chunk):
                page.insert_text(((index % 8) * 64 + 16, (index // 8) * 64 + 44), character, fontname="GlyphProbe", fontsize=12)
            image = page.get_pixmap(colorspace=fitz.csGRAY, alpha=False, matrix=fitz.Matrix(2, 2))
            samples = image.samples
            for index in range(len(chunk)):
                left, top = (index % 8) * 128 + 8, (index // 8) * 128 + 8
                ink = []
                for row in range(top, top + 112):
                    segment = samples[row * image.stride + left:row * image.stride + left + 112]
                    columns = [column for column, value in enumerate(segment) if value < 255]
                    if columns:
                        ink.append((row, left + min(columns), left + max(columns) + 1))
                if not ink:
                    return False
                origin_x, origin_y = ((index % 8) * 64 + 16) * 2, ((index // 8) * 64 + 44) * 2
                glyph_bounds[chunk[index]] = fitz.Rect(
                    (min(item[1] for item in ink) - origin_x) / 24,
                    (origin_y - ink[-1][0] - 1) / 24,
                    (max(item[2] for item in ink) - origin_x) / 24,
                    (origin_y - ink[0][0]) / 24,
                )
            probe.delete_page(0)
    return True


@dataclass
class ReplacementFont:
    font: fitz.Font
    options: dict[str, Any]
    source_name: str | None
    substituted: bool
    reason: str | None = None
    buffer: bytes | None = None
    glyph_bounds: dict[str, fitz.Rect] | None = None
    reuse_xref: int | None = None

    def profile(self) -> dict[str, str]:
        if self.reuse_xref is not None:
            source = "embedded"
        elif self.buffer is not None:
            source = "system"
        elif self.substituted:
            source = "fallback"
        else:
            source = "standard"
        return font_profile_for_source(
            self.source_name,
            backend_font=self.options.get("fontname") or self.font.name,
            source=source,
        )

    def _attach_unicode_map(self, document: fitz.Document, font_xref: int, text: str) -> None:
        entries = [
            f"<{self.font.has_glyph(ord(character), fallback=False):04x}> <{character.encode('utf-16-be').hex()}>"
            for character in sorted(set(text))
        ]
        mapping = [
            "/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap",
            "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
            "/CMapName /PdfTextEditUnicode def", "/CMapType 2 def",
            "1 begincodespacerange", "<0000> <ffff>", "endcodespacerange",
        ]
        for offset in range(0, len(entries), 100):
            chunk = entries[offset:offset + 100]
            mapping.extend([f"{len(chunk)} beginbfchar", *chunk, "endbfchar"])
        mapping.extend(["endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end"])
        unicode_xref = document.get_new_xref()
        document.update_object(unicode_xref, "<<>>")
        document.update_stream(unicode_xref, "\n".join(mapping).encode("ascii"))
        document.xref_set_key(font_xref, "ToUnicode", f"{unicode_xref} 0 R")

    def register(self, page: fitz.Page, text: str) -> None:
        font_name = self.options["fontname"]
        document = page.parent
        if self.reuse_xref is not None:
            if document.xref_get_key(self.reuse_xref, "Encoding") != ("name", "/Identity-H"):
                raise ValueError("The replacement font does not use the verified glyph encoding.")
            document.xref_set_key(page.xref, f"Resources/Font/{font_name}", f"{self.reuse_xref} 0 R")
        elif self.buffer:
            original_xref = page.insert_font(fontname=font_name, fontbuffer=self.buffer)
            if document.xref_get_key(original_xref, "Encoding") != ("name", "/Identity-H"):
                raise ValueError("The replacement font does not use the verified glyph encoding.")
            self._attach_unicode_map(document, original_xref, text)

    def style(self, font_size: float) -> dict[str, Any]:
        return {
            "sourceFont": self.source_name, "fontName": self.font.name,
            "fontSize": font_size, "fontSubstituted": self.substituted, "reason": self.reason,
        }


def select_replacement_font(
    page: fitz.Page,
    source_name: str | None,
    text: str,
    fallback: Callable[[str], dict[str, str]],
) -> ReplacementFont:
    reason = "无法唯一对应原字体，或选区包含不同字体"
    resources = None
    try:
        resources = page.get_fonts(full=True)
        source_family = font_family_key(source_name)
        matches = [item for item in resources if source_family and font_family_key(item[3]) == source_family]
        if matches:
            resource = sorted(matches, key=lambda item: not str(item[4]).startswith("PdfTextEdit"))[0]
            _, extension, font_type, buffer = page.parent.extract_font(resource[0])
            alias = STANDARD_FONTS.get(normalized_font_name(source_name or ""))
            if buffer and extension in {"ttf", "otf", "cff", "cid"}:
                font = fitz.Font(fontbuffer=buffer)
                glyph_bounds = {}
                if has_visible_glyphs(font, buffer, text, glyph_bounds):
                    encoding = page.parent.xref_get_key(resource[0], "Encoding")
                    if encoding == ("name", "/Identity-H"):
                        name = unused_font_name(resources)
                        return ReplacementFont(font, {"fontname": name}, source_name, False, glyph_bounds=glyph_bounds, reuse_xref=resource[0])
                    name = unused_font_name(resources)
                    return ReplacementFont(font, {"fontname": name}, source_name, False, buffer=buffer, glyph_bounds=glyph_bounds)
                reason = "原嵌入字体/子集的字符映射或字形覆盖无法验证"
            elif alias and font_type == "Type1":
                font = fitz.Font(fontname=alias)
                if all(ord(character) <= 255 and font.has_glyph(ord(character), fallback=False) for character in text):
                    return ReplacementFont(font, {"fontname": alias}, source_name, False)
                reason = "原字体不支持替换文字的字符"
            else:
                reason = "原字体未嵌入或字体格式暂不支持安全复用"
    except Exception:
        reason = "原字体无法安全读取或重新嵌入"
    builtin_alias = (
        STANDARD_FONTS.get(normalized_font_name(source_name or ""))
        or BUILTIN_FAMILY_FONTS.get(font_family_key(source_name))
    )
    if resources is not None and builtin_alias:
        builtin_font = fitz.Font(fontname=builtin_alias)
        if all(ord(character) <= 255 and builtin_font.has_glyph(ord(character), fallback=False) for character in text):
            return ReplacementFont(builtin_font, {"fontname": builtin_alias}, source_name, False)

    filename = SYSTEM_FONTS.get(normalized_font_name(source_name or ""))
    if resources is not None and filename:
        path = Path("C:/Windows/Fonts") / filename
        if path.is_file():
            try:
                font = fitz.Font(fontfile=str(path))
                buffer = font.buffer
                glyph_bounds = {}
                if has_visible_glyphs(font, buffer, text, glyph_bounds):
                    return ReplacementFont(font, {"fontname": unused_font_name(resources)}, source_name, False, buffer=buffer, glyph_bounds=glyph_bounds)
            except Exception:
                reason = "同名字体的系统字体文件无法安全复用"
    options = fallback(text)
    font = fitz.Font(fontfile=options["fontfile"]) if "fontfile" in options else fitz.Font(fontname=options["fontname"])
    return ReplacementFont(font, options, source_name, True, reason)
