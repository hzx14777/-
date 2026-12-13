#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
生成 Android 启动图标与启动图（品牌版，替代 Capacitor 默认模板图）。

设计令牌与 Web 端一致（src/constants/theme.ts）：
  深海军蓝 #0A1729 / 主蓝 #1657D6 / 准入金 #C89B3C
图形：盾牌 + 金色对勾，寓意「考试 / 资格 / 合规」。

用法（需 Pillow）：
    python scripts/gen-android-icons.py
输出覆盖 android/app/src/main/res 下的 mipmap-*/ic_launcher*.png 与 drawable*/splash.png
"""
import glob
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RES = os.path.join(ROOT, 'android', 'app', 'src', 'main', 'res')

NAVY = (10, 23, 41)
PRIMARY = (22, 87, 214)
GOLD = (200, 155, 60)
WHITE = (255, 255, 255)

SS = 4  # 超采样倍数，先大后缩，边缘更干净


def shield_points(cx, cy, w, h):
    """盾牌轮廓（上宽下尖），(cx, cy) 为中心，w/h 为外接宽高"""
    x0, x1 = cx - w / 2, cx + w / 2
    y0, y1 = cy - h / 2, cy + h / 2
    return [
        (x0 + w * 0.10, y0 + h * 0.10),
        (cx, y0 + h * 0.02),
        (x1 - w * 0.10, y0 + h * 0.10),
        (x1 - w * 0.02, y0 + h * 0.46),
        (cx, y1),
        (x0 + w * 0.02, y0 + h * 0.46),
    ]


def draw_gradient(w, h):
    """对角渐变：左上主蓝 → 右下深蓝"""
    base = Image.new('RGB', (w, h), NAVY)
    d = ImageDraw.Draw(base)
    for i in range(int(w * 1.5)):
        t = i / max(1, w * 1.5 - 1)
        c = tuple(int(PRIMARY[k] + (NAVY[k] - PRIMARY[k]) * t) for k in range(3))
        d.line([(i, 0), (0, i)], fill=c, width=2)
    # 对角线方向渐变需要再叠一层水平过渡，避免出现条纹硬边
    blur = base.filter(__import__('PIL.ImageFilter', fromlist=['ImageFilter']).GaussianBlur(w / 12))
    return blur


def draw_emblem(img, cx, cy, w, h, outline=WHITE, thick=None):
    """在图片上画盾牌 + 对勾（盾牌用「外轮廓填充 - 内轮廓挖空」实现，避免折线接缝）"""
    d = ImageDraw.Draw(img)
    if thick is None:
        thick = max(1, int(w * 0.075))
    outer = shield_points(cx, cy, w, h)
    inner_w, inner_h = w - thick * 2.05, h - thick * 2.05
    inner = shield_points(cx, cy, inner_w, inner_h)
    mask = Image.new('L', img.size, 0)
    md = ImageDraw.Draw(mask)
    md.polygon(outer, fill=255)
    md.polygon(inner, fill=0)
    layer = Image.new('RGBA', img.size, outline + (255,))
    img.paste(layer, (0, 0), mask)

    # 对勾（金色，圆头）
    cw = w * 0.46
    ch = h * 0.30
    p1 = (cx - cw * 0.55, cy + ch * 0.05)
    p2 = (cx - cw * 0.10, cy + ch * 0.55)
    p3 = (cx + cw * 0.62, cy - ch * 0.62)
    d.line([p1, p2, p3], fill=GOLD, width=int(thick * 1.15), joint='curve')
    r = int(thick * 0.575)
    for p in (p1, p2, p3):
        d.ellipse([p[0] - r, p[1] - r, p[0] + r, p[1] + r], fill=GOLD)


def rounded_mask(size, radius_ratio=0.225):
    m = Image.new('L', (size, size), 0)
    d = ImageDraw.Draw(m)
    r = int(size * radius_ratio)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=r, fill=255)
    return m


def circle_mask(size):
    m = Image.new('L', (size, size), 0)
    d = ImageDraw.Draw(m)
    d.ellipse([0, 0, size - 1, size - 1], fill=255)
    return m


def launcher(size, round_icon=False):
    S = size * SS
    bg = draw_gradient(S, S).convert('RGBA')
    draw_emblem(bg, S / 2, S / 2, S * 0.60, S * 0.66)
    mask = circle_mask(S) if round_icon else rounded_mask(S)
    out = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    out.paste(bg, (0, 0), mask)
    return out.resize((size, size), Image.LANCZOS)


def foreground(size):
    """自适应图标前景：透明底，图形压在 108dp 画布中间 66dp 安全区内"""
    S = size * SS
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    draw_emblem(img, S / 2, S / 2, S * 0.42, S * 0.46, outline=WHITE)
    return img.resize((size, size), Image.LANCZOS)


def load_font(px, bold=True):
    cands = [
        'C:/Windows/Fonts/msyhbd.ttc' if bold else 'C:/Windows/Fonts/msyh.ttc',
        'C:/Windows/Fonts/msyh.ttc',
        '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    ]
    for c in cands:
        if os.path.exists(c):
            try:
                return ImageFont.truetype(c, px)
            except Exception:
                continue
    return ImageFont.load_default()


def splash(width, height):
    S = 1
    img = Image.new('RGBA', (width * S, height * S), WHITE + (255,))
    short = min(width, height)
    logo = short * 0.30
    cx, cy = width / 2, height / 2 - short * 0.05
    draw_emblem(img, cx, cy, logo, logo * 1.1, outline=NAVY, thick=max(2, int(logo * 0.065)))
    # 标题与副标题（小尺寸图不画字，避免糊成一团）
    if short >= 360:
        f1 = load_font(int(short * 0.072), bold=True)
        f2 = load_font(int(short * 0.040), bold=False)
        d = ImageDraw.Draw(img)

        def center(text, y, font, fill):
            tw = d.textlength(text, font=font)
            d.text((width / 2 - tw / 2, y), text, font=font, fill=fill)

        center('警院智慧考试平台', cy + short * 0.20, f1, NAVY)
        center('Examination Platform', cy + short * 0.20 + short * 0.10, f2, (107, 122, 144))
    return img.convert('RGB')


def main():
    launcher_sizes = {'mdpi': 48, 'hdpi': 72, 'xhdpi': 96, 'xxhdpi': 144, 'xxxhdpi': 192}
    fg_sizes = {'mdpi': 108, 'hdpi': 162, 'xhdpi': 216, 'xxhdpi': 324, 'xxxhdpi': 432}

    for dpi, size in launcher_sizes.items():
        d = os.path.join(RES, f'mipmap-{dpi}')
        launcher(size).save(os.path.join(d, 'ic_launcher.png'))
        launcher(size, round_icon=True).save(os.path.join(d, 'ic_launcher_round.png'))
    for dpi, size in fg_sizes.items():
        foreground(size).save(os.path.join(RES, f'mipmap-{dpi}', 'ic_launcher_foreground.png'))

    for p in glob.glob(os.path.join(RES, 'drawable*', 'splash.png')):
        w, h = Image.open(p).size
        splash(w, h).save(p)

    print('icons & splash regenerated ->', RES)


if __name__ == '__main__':
    main()
