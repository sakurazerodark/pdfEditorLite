"""Pure PDF export geometry, color, and replacement-font helpers."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

import fitz
from fastapi import HTTPException
from fastapi import HTTPException


CJK_FONT_ENV = "PDF_SERVICE_CJK_FONT"
CJK_FONT_CANDIDATES = [
    "C:/Windows/Fonts/NotoSansSC-VF.ttf",
    "C:/Windows/Fonts/msyh.ttc",
    "C:/Windows/Fonts/simsun.ttc",
    "C:/Windows/Fonts/simhei.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansSC-Regular.otf",
]


def parse_hex_color(value: str | None, fallback: tuple[float, float, float] = (0, 0, 0)) -> tuple[float, float, float]:
    if not isinstance(value, str) or not value.startswith("#") or len(value) != 7:
        return fallback
    try:
        return (
            int(value[1:3], 16) / 255,
            int(value[3:5], 16) / 255,
            int(value[5:7], 16) / 255,
        )
    except ValueError:
        return fallback


def contains_non_ascii(text: str) -> bool:
    return any(ord(character) > 127 for character in text)


def resolve_cjk_font_path() -> str | None:
    configured = os.environ.get(CJK_FONT_ENV)
    if configured:
        path = Path(configured)
        if not path.exists():
            raise HTTPException(status_code=500, detail=f"{CJK_FONT_ENV} does not exist: {configured}")
        return str(path)

    for candidate in CJK_FONT_CANDIDATES:
        path = Path(candidate)
        if path.exists():
            return str(path)
    return None


def get_font_options(text: str) -> dict[str, str]:
    if not contains_non_ascii(text):
        return {"fontname": "helv"}
    font_path = resolve_cjk_font_path()
    if not font_path:
        raise HTTPException(
            status_code=422,
            detail=(
                f"CJK export requires a font file. Set {CJK_FONT_ENV} "
                "to a CJK-capable .ttf/.ttc/.otf file."
            ),
        )
    return {"fontname": "cjk", "fontfile": font_path}


def pdf_point_to_page(page: fitz.Page, point: tuple[float, float]) -> fitz.Point:
    return fitz.Point(float(point[0]), float(point[1])) * page.transformation_matrix


def rect_from_points(points: list[fitz.Point]) -> fitz.Rect | None:
    if len(points) < 2:
        return None
    xs = [point.x for point in points]
    ys = [point.y for point in points]
    return fitz.Rect(min(xs), min(ys), max(xs), max(ys))


def get_edit_rect(area: dict[str, Any], page: fitz.Page) -> fitz.Rect | None:
    try:
        x = float(area["pdfX"])
        pdf_y = float(area["pdfY"])
        width = float(area["pdfW"])
        height = float(area["pdfH"])
    except (KeyError, TypeError, ValueError):
        return None
    if width <= 0 or height <= 0:
        return None
    points = [
        pdf_point_to_page(page, (x, pdf_y)),
        pdf_point_to_page(page, (x + width, pdf_y)),
        pdf_point_to_page(page, (x, pdf_y + height)),
        pdf_point_to_page(page, (x + width, pdf_y + height)),
    ]
    return rect_from_points(points)
