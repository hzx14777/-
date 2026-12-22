#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
生成 PWA / 主屏图标（P1-08）

复用 gen-android-icons.py 的品牌绘制（深海军蓝渐变 + 盾牌 + 金色对勾），保证 Web / Android / iOS / 鸿蒙
四处图标同一套视觉。输出到 public/icons/（Vite 构建时原样复制到 dist / dist-app 根目录）：

  icon-192.png             PWA 192（圆角透明底，purpose=any）
  icon-512.png             PWA 512（圆角透明底，purpose=any）
  icon-512-maskable.png    512 全出血不透明（图形压在安全区内，purpose=maskable）
  apple-touch-icon.png     180 全出血不透明方形（iOS 自己切圆角，不能带透明边）
  favicon-32.png           32 圆角图标（浏览器标签页）

用法（需 Pillow）：
    python scripts/gen-pwa-icons.py
"""
import importlib.util
import os
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'public', 'icons')

spec = importlib.util.spec_from_file_location('gen_android_icons', os.path.join(ROOT, 'scripts', 'gen-android-icons.py'))
icons = importlib.util.module_from_spec(spec)
spec.loader.exec_module(icons)


def full_bleed(size, emblem_w_ratio=0.58, ss=4):
    """全出血不透明方形（无透明边）：给 maskable 与 apple-touch-icon 用"""
    s = size * ss
    bg = icons.draw_gradient(s, s).convert('RGBA')
    icons.draw_emblem(bg, s / 2, s / 2 + s * 0.01, s * emblem_w_ratio, s * emblem_w_ratio * 1.12)
    return bg.resize((size, size), Image.LANCZOS).convert('RGB')


def main():
    os.makedirs(OUT, exist_ok=True)
    jobs = {
        'icon-192.png': icons.launcher(192),
        'icon-512.png': icons.launcher(512),
        'icon-512-maskable.png': full_bleed(512, emblem_w_ratio=0.46),
        'apple-touch-icon.png': full_bleed(180, emblem_w_ratio=0.60),
        'favicon-32.png': icons.launcher(32),
    }
    for name, img in jobs.items():
        path = os.path.join(OUT, name)
        img.save(path, format='PNG', optimize=True)
        print(f'{name:24s} {img.size[0]}x{img.size[1]}  {os.path.getsize(path)} bytes')
    print('PWA icons ->', OUT)


if __name__ == '__main__':
    main()
