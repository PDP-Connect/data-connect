# /// script
# requires-python = ">=3.11"
# dependencies = ["ds_store==1.3.1", "mac_alias==2.2.2", "pillow==11.3.0"]
# ///
# Copyright The PDP-Connect Contributors
# SPDX-License-Identifier: Apache-2.0
"""Draws what a person sees when they open the Mac disk image: the app, an arrow and the Applications folder.

Writes `background.png` and `DS_Store` beside this file. Both are committed, and the release only copies them, so a
release needs no Finder. Run again after changing a position or the picture: `uv run scripts/macos-dmg-layout/make.py`.
"""

from datetime import datetime, timezone
from pathlib import Path

from ds_store import DSStore
from mac_alias import (
    ALIAS_EJECTABLE_DISK,
    ALIAS_HFS_VOLUME_SIGNATURE,
    ALIAS_KIND_FILE,
    Alias,
    TargetInfo,
    VolumeInfo,
)
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
FONT = HERE / "../../reference-implementation/vendor/brand/fonts/InterVariable.ttf"
VOLUME = "DataConnect"
WIDTH, HEIGHT = 660, 340
ICON = 128
ICON_Y = 180
APP_X, FOLDER_X = 180, 480
SCALE = 2  # drawn for sharp screens; the 144 dpi mark makes Finder show it at WIDTH x HEIGHT

PAPER, INK, ARROW = (253, 253, 252), (27, 24, 22), (0, 101, 163)


def background() -> None:
    image = Image.new("RGB", (WIDTH * SCALE, HEIGHT * SCALE), PAPER)
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype(str(FONT), 17 * SCALE)
    font.set_variation_by_axes([17, 500])
    draw.text((WIDTH * SCALE / 2, 56 * SCALE), "Drag DataConnect to Applications", font=font, fill=INK, anchor="mm")
    y, left, right, head, stroke = ICON_Y * SCALE, 290 * SCALE, 370 * SCALE, 13 * SCALE, 4 * SCALE
    draw.line([(left, y), (right, y)], fill=ARROW, width=stroke)
    draw.line([(right - head, y - head), (right, y), (right - head, y + head)], fill=ARROW, width=stroke, joint="curve")
    for x, dot_y in [(left, y), (right, y), (right - head, y - head), (right - head, y + head)]:
        r = stroke / 2
        draw.ellipse([x - r, dot_y - r, x + r, dot_y + r], fill=ARROW)
    image.save(HERE / "background.png", dpi=(72 * SCALE, 72 * SCALE), optimize=True)


def window() -> None:
    # The picture is found by volume name and path; the numbers only have to be well formed.
    made = datetime(2026, 1, 1, tzinfo=timezone.utc)
    volume = VolumeInfo(VOLUME, made, b"H+", ALIAS_EJECTABLE_DISK, 0, b"\0\0")
    target = TargetInfo(ALIAS_KIND_FILE, "background.png", 0, 0, made, b"\0\0\0\0", b"\0\0\0\0")
    target.folder_name = ".background"
    target.carbon_path = f"{VOLUME}:.background:background.png"
    target.posix_path = "/.background/background.png"
    volume.posix_path = f"/Volumes/{VOLUME}"
    path = HERE / "DS_Store"
    path.unlink(missing_ok=True)
    with DSStore.open(str(path), "w+") as store:
        store["."]["bwsp"] = {
            "ShowStatusBar": False,
            "ShowToolbar": False,
            "ShowTabView": False,
            "ShowPathbar": False,
            "ShowSidebar": False,
            "ContainerShowSidebar": False,
            "WindowBounds": f"{{{{200, 200}}, {{{WIDTH}, {HEIGHT + 28}}}}}",
        }
        store["."]["icvp"] = {
            "viewOptionsVersion": 1,
            "backgroundType": 2,
            "backgroundColorRed": 1.0,
            "backgroundColorGreen": 1.0,
            "backgroundColorBlue": 1.0,
            "backgroundImageAlias": Alias(volume=volume, target=target).to_bytes(),
            "gridOffsetX": 0.0,
            "gridOffsetY": 0.0,
            "gridSpacing": 100.0,
            "arrangeBy": "none",
            "showIconPreview": False,
            "showItemInfo": False,
            "labelOnBottom": True,
            "textSize": 13.0,
            "iconSize": float(ICON),
            "scrollPositionX": 0.0,
            "scrollPositionY": 0.0,
        }
        store["."]["vSrn"] = ("long", 1)
        store["DataConnect.app"]["Iloc"] = (APP_X, ICON_Y)
        store["Applications"]["Iloc"] = (FOLDER_X, ICON_Y)


background()
window()
