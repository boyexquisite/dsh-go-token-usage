#!/usr/bin/env python3
"""Draw a usage card with Pillow. Use the supplied English labels if no CJK font is available."""
import json
import os
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

WIDTH = 810
MARGIN = 40
ROW_HEIGHT = 112
ROW_GAP = 12
RADIUS = 22
BG = "#FFFFFF"
INK = "#1B2130"
MUTED = "#5C6473"
MODELS_BG = "#F4F6FB"
BAR_BG = "#E4E9F2"
DIVIDER = "#E4E9F2"

FONT_REGULAR = [
    "/system/fonts/NotoSansCJK-Regular.ttc",
    "/system/fonts/NotoSansCJKsc-Regular.otf",
    "/system/fonts/DroidSansFallback.ttf",
    "/data/data/com.termux/files/usr/share/fonts/TTF/NotoSansCJK-Regular.ttc",
    "/data/data/com.termux/files/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/data/data/com.termux/files/usr/share/fonts/NotoSansCJK-Regular.ttc",
    "/data/data/com.termux/files/usr/share/fonts/TTF/wqy-zenhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/System/Library/Fonts/PingFang.ttc",
    "C:/Windows/Fonts/msyh.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]
FONT_BOLD = [
    "/system/fonts/NotoSansCJK-Bold.ttc",
    "/system/fonts/NotoSansCJKsc-Bold.otf",
    "/data/data/com.termux/files/usr/share/fonts/TTF/NotoSansCJK-Bold.ttc",
    "/data/data/com.termux/files/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "/data/data/com.termux/files/usr/share/fonts/TTF/wqy-zenhei.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
    "/system/fonts/DroidSansFallback.ttf",
    "/System/Library/Fonts/PingFang.ttc",
    "C:/Windows/Fonts/msyhbd.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
FORCE_ASCII = os.environ.get("DSH_TOKEN_USAGE_FORCE_ASCII", "").strip().lower() not in ("", "0", "false")


def first_existing(paths):
    for path in paths:
        if Path(path).exists():
            return path
    return None


if FORCE_ASCII:
    REGULAR_PATH = first_existing(["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"])
    BOLD_PATH = first_existing(["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"]) or REGULAR_PATH
else:
    REGULAR_PATH = first_existing(FONT_REGULAR)
    BOLD_PATH = first_existing(FONT_BOLD) or REGULAR_PATH


def glyph_pixels(font, char):
    glyph = Image.new("L", (32, 32), 0)
    ImageDraw.Draw(glyph).text((0, 0), char, font=font, fill=255)
    return glyph.tobytes()


def supports_cjk(path):
    if path is None:
        return False
    try:
        probe = ImageFont.truetype(path, 24)
        return glyph_pixels(probe, "累") != glyph_pixels(probe, "今")
    except Exception:
        return False


CJK_OK = supports_cjk(REGULAR_PATH)
if CJK_OK and not supports_cjk(BOLD_PATH):
    BOLD_PATH = REGULAR_PATH


def font(size, bold=False):
    path = BOLD_PATH if bold else REGULAR_PATH
    if path:
        try:
            return ImageFont.truetype(path, size)
        except (ImportError, OSError):
            pass
    try:
        fallback = ImageFont.load_default(size=size)
    except (TypeError, ImportError, OSError):
        fallback = ImageFont.load_default()
    if not hasattr(fallback, "size"):
        # Pillow before 10.1 or without FreeType has an 11px Latin-1 bitmap.
        fallback.card_scale = max(1, round(size / 11))
    return fallback


def tint(hex_color, amount=0.10):
    value = hex_color.lstrip("#")
    rgb = tuple(int(value[i : i + 2], 16) for i in (0, 2, 4))
    bg = (255, 255, 255)
    return tuple(round(bg[i] * (1 - amount) + rgb[i] * amount) for i in range(3))


def bitmap_text(text):
    return text.replace("…", "...").replace("—", "-").encode("latin-1", "replace").decode("latin-1")


def label(draw, xy, text, font, fill):
    scale = getattr(font, "card_scale", 0)
    if not scale:
        draw.text(xy, text, font=font, fill=fill)
    elif text:
        mask = font.getmask(bitmap_text(text), "L")
        width, height = mask.size
        raster = Image.frombytes("L", (width, height), bytes(mask))
        draw.bitmap(xy, raster.resize((width * scale, height * scale)), fill=fill)


def safe_text_length(draw, text, fnt):
    if hasattr(fnt, 'card_scale'):
        return fnt.getmask(bitmap_text(text)).size[0] * fnt.card_scale
    try:
        return draw.textlength(text, font=fnt)
    except Exception:
        size = getattr(fnt, "size", 16) or 16
        return len(text) * size * 0.6


def fit(draw, text, fnt, max_width):
    text = " ".join(str(text).split())
    if not text:
        return text
    if safe_text_length(draw, text, fnt) <= max_width:
        return text
    ellipsis = "…"
    if safe_text_length(draw, ellipsis, fnt) > max_width:
        return ""
    while text and safe_text_length(draw, text + ellipsis, fnt) > max_width:
        text = text[:-1]
    return f"{text}{ellipsis}" if text else ellipsis


def fallback_labels(data):
    fallback = data.get("fallback")
    return fallback if isinstance(fallback, dict) else None


def apply_fallback(data, fallback):
    if fallback is None:
        return data
    out = dict(data)
    for key in ("title", "subtitle", "clientsTitle", "modelsTitle", "modelCol", "sourceCol", "tokensCol", "footer"):
        value = fallback.get(key)
        if isinstance(value, str) and value:
            out[key] = value
    rows = data.get("rows", [])
    fallback_rows = fallback.get("rows") if isinstance(fallback.get("rows"), list) else []
    merged_rows = []
    for index, row in enumerate(rows):
        merged = dict(row)
        if index < len(fallback_rows) and isinstance(fallback_rows[index], dict):
            for key in ("label", "meta", "extra"):
                value = fallback_rows[index].get(key)
                if isinstance(value, str) and value:
                    merged[key] = value
        merged_rows.append(merged)
    out["rows"] = merged_rows
    clients = [dict(client) for client in data.get("clients", [])]
    fallback_clients = fallback.get("clients") if isinstance(fallback.get("clients"), list) else []
    for index, client in enumerate(clients):
        if index < len(fallback_clients) and isinstance(fallback_clients[index], dict):
            for key in ("name", "status", "notice"):
                value = fallback_clients[index].get(key)
                if isinstance(value, str) and value:
                    client[key] = value
    out["clients"] = clients
    models = [dict(model) for model in data.get("models", [])]
    fallback_models = fallback.get("models") if isinstance(fallback.get("models"), list) else []
    for index, model in enumerate(models):
        if index < len(fallback_models) and isinstance(fallback_models[index], dict):
            value = fallback_models[index].get("source")
            if isinstance(value, str) and value:
                model["source"] = value
    out["models"] = models
    return out


def render(data, output):
    if not CJK_OK:
        data = apply_fallback(data, fallback_labels(data))
    rows = data.get("rows", [])
    clients = data.get("clients", [])
    models = data.get("models", [])

    clients_height = 0
    if clients:
        clients_height = 66 + 54 * len(clients) + 18

    models_height = 0
    if models:
        models_height = 86 + 46 * len(models) + 20

    extra_gap = 14 if (clients and models) else 0
    height = 150 + len(rows) * (ROW_HEIGHT + ROW_GAP) + 16 + clients_height + extra_gap + models_height + 64
    image = Image.new("RGB", (WIDTH, height), BG)
    draw = ImageDraw.Draw(image)

    title_font = font(40, bold=True)
    subtitle_font = font(19)
    label_font = font(22, bold=True)
    value_font = font(42, bold=True)
    unit_font = font(18)
    meta_font = font(19)
    extra_font = font(17)
    section_font = font(23, bold=True)
    head_font = font(17)
    model_font = font(23)
    model_meta_font = font(19)
    footer_font = font(16)

    x = MARGIN
    right = WIDTH - MARGIN

    label(draw, (x, 42), fit(draw, data.get("title", ""), title_font, right - x), font=title_font, fill=INK)
    label(draw, (x, 94), fit(draw, data.get("subtitle", ""), subtitle_font, right - x), font=subtitle_font, fill=MUTED)

    y = 150
    for row in rows:
        color = row.get("color", "#3D6FD6")
        draw.rounded_rectangle((x, y, right, y + ROW_HEIGHT), radius=RADIUS, fill=tint(color))
        pad = 24
        label(draw, (x + pad, y + 16), row.get("label", ""), font=label_font, fill=color)
        value = row.get("value", "—")
        label(draw, (x + pad, y + 42), value, font=value_font, fill=color)
        unit = row.get("unit", "")
        if unit:
            label(draw, (x + pad + safe_text_length(draw, value, value_font) + 8, y + 62), unit, font=unit_font, fill=MUTED)
        meta = row.get("meta", "")
        if meta:
            available = right - x - pad * 2 - safe_text_length(draw, row.get("label", ""), label_font) - 16
            meta = fit(draw, meta, meta_font, available)
            label(draw, (right - pad - safe_text_length(draw, meta, meta_font), y + 20), meta, font=meta_font, fill=MUTED)
        extra = row.get("extra", "")
        if extra:
            available = right - x - pad * 2 - safe_text_length(draw, value, value_font) - safe_text_length(draw, unit, unit_font) - 24
            extra = fit(draw, extra, extra_font, available)
            label(draw, (right - pad - safe_text_length(draw, extra, extra_font), y + 62), extra, font=extra_font, fill=MUTED)
        y += ROW_HEIGHT + ROW_GAP

    if clients:
        y += 4
        card_top = y
        card_bottom = y + clients_height
        draw.rounded_rectangle((x, card_top, right, card_bottom), radius=RADIUS, fill=MODELS_BG)
        pad = 24
        label(draw, (x + pad, y + 18), data.get("clientsTitle", ""), font=section_font, fill=INK)
        row_y = y + 62
        bar_left = x + pad
        bar_right = right - pad
        bar_width = bar_right - bar_left
        for client in clients:
            pct = str(client.get("percent", "—"))
            val = str(client.get("value", "—"))
            right_label = f"{pct} · {val}" if pct != "—" else client.get("status", "—")
            right_w = safe_text_length(draw, right_label, model_meta_font)
            name = client.get("name", "")
            if pct != "—" and client.get("notice"):
                name += " · " + client["notice"]
            name = fit(draw, name, model_font, bar_width - right_w - 16)
            label(draw, (bar_left, row_y), name, font=model_font, fill=INK)
            label(draw, (bar_right - right_w, row_y + 3), right_label, font=model_meta_font, fill=MUTED)
            bar_y = row_y + 37
            draw.rounded_rectangle((bar_left, bar_y, bar_right - 1, bar_y + 7), radius=4, fill=BAR_BG)
            ratio = client.get("ratio", 0)
            try:
                ratio = max(0.0, min(1.0, float(ratio)))
            except Exception:
                ratio = 0.0
            if ratio > 0:
                fill_w = max(1, round(bar_width * ratio))
                draw.rounded_rectangle(
                    (bar_left, bar_y, bar_left + fill_w - 1, bar_y + 7),
                    radius=min(4, fill_w // 2),
                    fill=client.get("color", "#3D6FD6"),
                )
            row_y += 54
        y = card_bottom + (extra_gap if models else 0)

    if models:
        y += 4 if not clients else 0
        card_top = y
        card_bottom = y + models_height
        draw.rounded_rectangle((x, card_top, right, card_bottom), radius=RADIUS, fill=MODELS_BG)
        pad = 24
        label(draw, (x + pad, y + 18), data.get("modelsTitle", ""), font=section_font, fill=INK)
        header_y = y + 54
        col_source = x + pad + 300
        label(draw, (x + pad, header_y), data.get("modelCol", ""), font=head_font, fill=MUTED)
        label(draw, (col_source, header_y), data.get("sourceCol", ""), font=head_font, fill=MUTED)
        tokens_head = data.get("tokensCol", "")
        label(draw, (right - pad - safe_text_length(draw, tokens_head, head_font), header_y), tokens_head, font=head_font, fill=MUTED)
        row_y = header_y + 24
        for index, model in enumerate(models):
            if index > 0:
                draw.line((x + pad, row_y - 2, right - pad, row_y - 2), fill=DIVIDER, width=1)
            name = fit(draw, model.get("name", ""), model_font, col_source - (x + pad) - 16)
            label(draw, (x + pad, row_y + 10), name, font=model_font, fill=INK)
            value = model.get("value", "")
            value_x = right - pad - safe_text_length(draw, value, model_font)
            source = model.get("source", "")
            if source:
                source_width = value_x - col_source - 12
                label(draw, (col_source, row_y + 13), fit(draw, source, model_meta_font, source_width), font=model_meta_font, fill=MUTED)
            label(draw, (value_x, row_y + 10), value, font=model_font, fill=INK)
            row_y += 46

    footer = fit(draw, data.get("footer", ""), footer_font, right - x)
    if footer:
        footer_width = safe_text_length(draw, footer, footer_font)
        label(draw, ((WIDTH - footer_width) / 2, height - 34), footer, font=footer_font, fill=MUTED)

    image.save(output, "PNG", optimize=True)
    return {"width": image.width, "height": image.height, "cjk": CJK_OK, "title": data.get("title", "")}


def main():
    if len(sys.argv) != 3:
        print("usage: render.py <input.json> <output.png>", file=sys.stderr)
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as handle:
        data = json.load(handle)
    info = render(data, sys.argv[2])
    print(json.dumps(info))
    return 0


if __name__ == "__main__":
    sys.exit(main())
