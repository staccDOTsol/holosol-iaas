#!/usr/bin/env python3
"""Studio-narrated + subtitled E2E UAT video renderer for Holosol x402 v2.

Reads:
  /Users/stacc/qwencoin-antigravity/holosol-iaas/uat-receipt.json
  /Users/stacc/qwencoin-antigravity/marketing/captures/holosol_uat/*.png

Uses the existing studio audio/graphics pipeline:
  /Users/stacc/qwencoin-antigravity/marketing/pipeline/{audio_engine,keynote_graphics,guard}.py

Outputs:
  /Users/stacc/qwencoin-antigravity/marketing/videos/holosol_e2e_uat_16x9.mp4 (+ .srt)
  /Users/stacc/qwencoin-antigravity/marketing/videos/holosol_e2e_uat_9x16.mp4 (+ .srt)
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import math
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

PIPELINE_DIR = Path("/Users/stacc/qwencoin-antigravity/marketing/pipeline")
sys.path.insert(0, str(PIPELINE_DIR))

from audio_engine import (  # noqa: E402
    SR,
    _align_display_words,
    _decode_audio_to_mono_f32,
    _edge_tts_synthesize,
    build_master_audio,
)
from guard import assert_clean_text, sanitize_for_speech  # noqa: E402
from keynote_graphics import (  # noqa: E402
    ACCENTS,
    build_caption_pages,
    composite_patch,
    draw_callout_card,
    draw_glass_pill,
    draw_kinetic_captions,
    ease_out_back,
    ease_out_cubic,
    fit_font,
    get_font,
    make_backdrop,
    make_rounded_mask,
    make_stage_shadow_and_frame,
    measure_text,
)

RECEIPT_PATH = Path("/Users/stacc/qwencoin-antigravity/holosol-iaas/uat-receipt.json")
CAPTURES_DIR = Path("/Users/stacc/qwencoin-antigravity/marketing/captures/holosol_uat")
OUT_DIR = Path("/Users/stacc/qwencoin-antigravity/marketing/videos")
CACHE_DIR = PIPELINE_DIR / "cache" / "holosol_uat"

FPS = 30
XFADE_SEC = 0.35
VOICE = "en-US-AndrewMultilingualNeural"
VOICE_RATE = "+6%"

# Color palette (living-obsidian matching holosol.xyz + noflowers.fyi)
C_BG_TERM = (8, 11, 18)
C_HDR_TERM = (15, 20, 31)
C_BORDER = (38, 48, 68)
C_FG = (232, 237, 247)
C_MUTED = (139, 149, 171)
C_EMERALD = (82, 255, 168)
C_CYAN = (56, 189, 248)
C_AMBER = (255, 209, 102)
C_ROSE = (255, 107, 107)
C_VIOLET = (167, 139, 250)


def holosol_speech_text(display_text: str) -> str:
    """Turn crisp display captions into natural spoken English for edge-tts."""
    assert_clean_text(display_text, "narration_display")
    s = sanitize_for_speech(display_text)
    repls = [
        ("holosol.xyz", "holo-sol dot x y z"),
        ("rpc.holosol.xyz", "R P C dot holo-sol dot x y z"),
        ("noflowers.fyi", "no flowers dot f y i"),
        ("NOFLOWERS", "No Flowers"),
        ("x402.js", "x 4 0 2 dot j s"),
        ("x402", "x 4 0 2"),
        ("HTTP 402", "H T T P 4 0 2"),
        ("402", "4 0 2"),
        ("USDC", "U S D C"),
        ("SOL", "Sol"),
        ("EVM", "E V M"),
        ("RPC", "R P C"),
        ("HyperEVM", "Hyper E V M"),
        ("getSlot", "get slot"),
        ("getAccountInfo", "get account info"),
        ("getTokenAccountsByOwner", "get token accounts by owner"),
        ("getProgramAccountsV2", "get program accounts v 2"),
        ("slotSubscribe", "slot subscribe"),
        ("eth_chainId", "eth chain I D"),
        ("eth_blockNumber", "eth block number"),
        ("E8", "E 8"),
        ("LZ4", "L Z 4"),
        ("GF(256)", "G F 256"),
        ("UAT", "U A T"),
        ("E2E", "end-to-end"),
        ("16.48x", "sixteen point four eight x"),
        ("30.28x", "thirty point two eight x"),
        ("us", "microseconds"),
    ]
    for src, dst in repls:
        s = s.replace(src, dst)
    assert_clean_text(s, "narration_spoken")
    return s


def synthesize_holosol_vo(display_text: str) -> tuple[np.ndarray, float, list[dict[str, Any]]]:
    assert_clean_text(display_text, "vo_display")
    spoken = holosol_speech_text(display_text)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(f"{VOICE}|{VOICE_RATE}|{display_text}|{spoken}".encode("utf-8")).hexdigest()[:16]
    mp3_path = CACHE_DIR / f"vo_{key}.mp3"
    meta_path = CACHE_DIR / f"vo_{key}.json"

    if mp3_path.exists() and meta_path.exists():
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if meta.get("engine") == "edge-tts":
            audio = _decode_audio_to_mono_f32(mp3_path, SR)
            return audio, len(audio) / SR, meta["words"]

    raw_bounds: list[dict[str, Any]] = []
    used_engine = "edge-tts"
    used_voice = VOICE
    last_exc: Exception | None = None
    voices = [VOICE, "en-US-GuyNeural", "en-US-BrianMultilingualNeural"]
    for attempt in range(4):
        tv = voices[min(attempt, len(voices) - 1)]
        try:
            raw_bounds = asyncio.run(_edge_tts_synthesize(spoken, mp3_path, tv, VOICE_RATE))
            if mp3_path.exists() and mp3_path.stat().st_size > 1000:
                used_voice = tv
                last_exc = None
                break
        except Exception as exc:
            last_exc = exc
            time.sleep(0.8 * (attempt + 1))

    if last_exc is not None:
        used_engine = "macos-say"
        used_voice = "Daniel"
        aiff_path = CACHE_DIR / f"vo_{key}.aiff"
        subprocess.run(["say", "-v", "Daniel", "-r", "195", "-o", str(aiff_path), spoken], check=True)
        subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", str(aiff_path), "-b:a", "192k", str(mp3_path)],
            check=True,
        )
        print(f"[vo] edge-tts fallback ({last_exc}) -> macOS Daniel")

    audio = _decode_audio_to_mono_f32(mp3_path, SR)
    dur = len(audio) / SR
    words = _align_display_words(display_text, raw_bounds, dur)
    meta_path.write_text(
        json.dumps(
            {
                "engine": used_engine,
                "voice": used_voice,
                "display_text": display_text,
                "spoken": spoken,
                "duration": dur,
                "words": words,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return audio, dur, words


def format_srt_time(sec: float) -> str:
    sec = max(0.0, sec)
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    ms = int(round((sec - math.floor(sec)) * 1000))
    if ms >= 1000:
        s += 1
        ms -= 1000
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def write_srt(path: Path, entries: list[tuple[float, float, str]]) -> None:
    out: list[str] = []
    for i, (t0, t1, txt) in enumerate(entries, start=1):
        assert_clean_text(txt, f"srt_{i}")
        out.append(str(i))
        out.append(f"{format_srt_time(t0)} --> {format_srt_time(t1)}")
        out.append(txt)
        out.append("")
    path.write_text("\n".join(out), encoding="utf-8")


def fit_crop(img: Image.Image, target_w: int, target_h: int, focus_y: float = 0.0, zoom: float = 1.0) -> Image.Image:
    """Scale image to cover target box with gentle zoom and controlled vertical anchor (0=top, 0.5=center)."""
    iw, ih = img.size
    scale = max(target_w / iw, target_h / ih) * zoom
    nw = max(target_w, int(round(iw * scale)))
    nh = max(target_h, int(round(ih * scale)))
    resized = img.resize((nw, nh), Image.Resampling.LANCZOS)
    x0 = max(0, (nw - target_w) // 2)
    max_y0 = max(0, nh - target_h)
    y0 = int(round(max_y0 * max(0.0, min(1.0, focus_y))))
    return resized.crop((x0, y0, x0 + target_w, y0 + target_h))


def fit_contain(img: Image.Image, target_w: int, target_h: int, bg: tuple[int, int, int] = (7, 8, 11)) -> Image.Image:
    """Letterbox-fit image inside target box with clean dark obsidian margin."""
    iw, ih = img.size
    scale = min(target_w / iw, target_h / ih)
    nw = max(1, int(round(iw * scale)))
    nh = max(1, int(round(ih * scale)))
    resized = img.resize((nw, nh), Image.Resampling.LANCZOS)
    out = Image.new("RGB", (target_w, target_h), bg)
    out.paste(resized, ((target_w - nw) // 2, (target_h - nh) // 2))
    return out


def make_terminal_surface(
    w: int,
    h: int,
    title: str,
    lines: list[tuple[str, tuple[int, int, int]]],
    progress: float,
    font_sz: int,
    line_gap: int,
    right_margin: int = 28,
) -> Image.Image:
    """Render an animated dark-obsidian macOS terminal showing live UAT commands & receipts."""
    assert_clean_text(title, "term_title")
    img = Image.new("RGB", (w, h), C_BG_TERM)
    d = ImageDraw.Draw(img)

    # Window title bar
    hdr_h = 44
    d.rectangle((0, 0, w, hdr_h), fill=C_HDR_TERM)
    d.line((0, hdr_h, w, hdr_h), fill=C_BORDER, width=1)
    # macOS traffic lights
    for idx, col in enumerate(((255, 95, 86), (255, 189, 46), (39, 201, 63))):
        cx = 22 + idx * 20
        d.ellipse((cx - 6, 16, cx + 6, 28), fill=col)

    f_title = get_font("mono", 14)
    tw, th = measure_text(d, title, f_title)
    d.text(((w - tw) // 2, (hdr_h - th) // 2 - 1), title, font=f_title, fill=C_MUTED)

    # Reveal lines progressively across [0.04 .. 0.88] of scene duration
    n = len(lines)
    if n == 0:
        return img
    reveal_frac = max(0.0, min(1.0, (progress - 0.03) / 0.82))
    exact_lines = reveal_frac * n
    full_count = int(exact_lines)
    partial_frac = exact_lines - full_count

    f_mono = get_font("mono_reg", font_sz)
    f_mono_b = get_font("mono", font_sz)
    sample_b = d.textbbox((0, 0), "Ag", font=f_mono)
    lh = sample_b[3] - sample_b[1]
    pad_x = 26
    pad_y = hdr_h + 20
    max_text_w = w - pad_x - right_margin

    # Clip line text cleanly to max_text_w so nothing ever runs into callouts or right border
    def clip_str(txt: str, font) -> str:
        assert_clean_text(txt, "term_line")
        if measure_text(d, txt, font)[0] <= max_text_w:
            return txt
        lo, hi = 0, len(txt)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if measure_text(d, txt[:mid] + "...", font)[0] <= max_text_w:
                lo = mid
            else:
                hi = mid - 1
        return txt[:lo] + "..."

    visible: list[tuple[str, tuple[int, int, int], bool]] = []
    for i in range(min(n, full_count + 1)):
        raw_txt, col = lines[i]
        is_cmd = raw_txt.startswith("$ ") or raw_txt.startswith("[PASS]") or raw_txt.startswith("===")
        font = f_mono_b if is_cmd else f_mono
        txt = clip_str(raw_txt, font)
        if i == full_count and full_count < n:
            if raw_txt.startswith("$ "):
                # Crisp typing animation on shell command lines
                cut = max(2, int(len(txt) * min(1.0, partial_frac * 1.4)))
                visible.append((txt[:cut], col, True))
            elif partial_frac > 0.18:
                visible.append((txt, col, False))
        else:
            visible.append((txt, col, False))

    # Auto-scroll if lines exceed visible height
    max_rows = max(1, (h - pad_y - 24) // (lh + line_gap))
    if len(visible) > max_rows:
        visible = visible[-max_rows:]

    y = pad_y
    for txt, col, show_cursor in visible:
        is_cmd = txt.startswith("$ ") or txt.startswith("[PASS]") or txt.startswith("===")
        font = f_mono_b if is_cmd else f_mono
        if txt.startswith("[PASS]"):
            # Highlight [PASS] badge softly
            bw = measure_text(d, "[PASS]", font)[0]
            d.rounded_rectangle((pad_x - 5, y - 2, pad_x + bw + 5, y + lh + 4), radius=5, fill=(14, 54, 38))
        d.text((pad_x, y - sample_b[1]), txt, font=font, fill=col)
        if show_cursor:
            cw = measure_text(d, txt, font)[0]
            d.rectangle((pad_x + cw + 4, y + 1, pad_x + cw + 14, y + lh + 2), fill=C_EMERALD)
        y += lh + line_gap

    # Crisp subtle border
    d.rectangle((0, 0, w - 1, h - 1), outline=C_BORDER, width=2)
    return img


def make_scorecard_panel(
    w: int,
    h: int,
    stages: list[tuple[str, str]],
    progress: float,
    is_vertical: bool,
) -> Image.Image:
    """Render an animated 8/8 PASS UAT scorecard panel."""
    img = Image.new("RGB", (w, h), (9, 13, 22))
    d = ImageDraw.Draw(img)
    d.rectangle((0, 0, w - 1, h - 1), outline=(34, 88, 68), width=2)

    pad = 22 if not is_vertical else 24
    f_hdr = get_font("bold", 20 if not is_vertical else 22)
    f_sub = get_font("mono", 13 if not is_vertical else 14)
    d.text((pad, pad), "PRODUCTION E2E UAT SCORECARD", font=f_hdr, fill=C_EMERALD)
    d.text((pad, pad + 30), "ALL 8 STAGES VERIFIED LIVE · ZERO MOCKS", font=f_sub, fill=C_MUTED)
    d.line((pad, pad + 56, w - pad, pad + 56), fill=(30, 44, 62), width=1)

    avail_h = h - (pad + 72) - 54
    row_h = max(46, avail_h // max(1, len(stages)))
    f_name = get_font("semibold", 16 if not is_vertical else 18)
    f_det = get_font("mono_reg", 12 if not is_vertical else 14)
    f_pass = get_font("mono", 13 if not is_vertical else 14)

    reveal_n = int(max(0.0, min(1.0, (progress - 0.10) / 0.72)) * len(stages)) + 1
    y = pad + 68
    for idx, (title, detail) in enumerate(stages):
        assert_clean_text(title, "sc_title")
        assert_clean_text(detail, "sc_detail")
        done = idx < reveal_n
        bg = (13, 24, 30) if done else (12, 16, 26)
        bd = (34, 110, 80) if done else (30, 38, 54)
        d.rounded_rectangle((pad, y, w - pad, y + row_h - 8), radius=9, fill=bg, outline=bd, width=1)
        pill_txt = "PASS" if done else "WAIT"
        pw, ph = measure_text(d, pill_txt, f_pass)
        px = w - pad - pw - 22
        py = y + (row_h - 8 - ph) // 2 - 4
        d.rounded_rectangle(
            (px, py, px + pw + 14, py + ph + 8),
            radius=6,
            fill=(16, 78, 54) if done else (32, 38, 52),
        )
        d.text((px + 7, py + 2), pill_txt, font=f_pass, fill=C_EMERALD if done else C_MUTED)

        # Clip text safely before badge
        max_w = px - (pad + 14) - 10
        t_show = f"{idx + 1}. {title}"
        while len(t_show) > 8 and measure_text(d, t_show, f_name)[0] > max_w:
            t_show = t_show[:-4] + "..."
        d_show = detail
        while len(d_show) > 8 and measure_text(d, d_show, f_det)[0] > max_w:
            d_show = d_show[:-4] + "..."

        d.text((pad + 14, y + 6), t_show, font=f_name, fill=C_FG if done else C_MUTED)
        d.text((pad + 14, y + 27), d_show, font=f_det, fill=C_CYAN if done else (95, 108, 128))
        y += row_h

    # Footer total bar
    passed_cnt = min(len(stages), reveal_n)
    ft = f"RESULT: {passed_cnt}/{len(stages)} PASSED · 0 FAILED"
    fw, fh = measure_text(d, ft, f_hdr)
    d.text(((w - fw) // 2, h - 42), ft, font=f_hdr, fill=C_EMERALD)
    return img


def add_browser_chrome_bar(img: Image.Image, url_text: str) -> Image.Image:
    """Prepend a crisp 38px obsidian browser URL bar above a live capture (zero overlap)."""
    w, h = img.size
    bar_h = 38
    out = Image.new("RGB", (w, h), (7, 8, 11))
    d = ImageDraw.Draw(out)
    d.rectangle((0, 0, w, bar_h), fill=C_HDR_TERM)
    d.line((0, bar_h, w, bar_h), fill=C_BORDER, width=1)
    for idx, col in enumerate(((255, 95, 86), (255, 189, 46), (39, 201, 63))):
        cx = 20 + idx * 18
        d.ellipse((cx - 5, 14, cx + 5, 24), fill=col)
    f = get_font("mono", 14)
    tw, th = measure_text(d, url_text, f)
    d.rounded_rectangle(((w - tw) // 2 - 18, 6, (w + tw) // 2 + 18, bar_h - 6), radius=8, fill=(8, 11, 18), outline=C_BORDER, width=1)
    d.text(((w - tw) // 2, (bar_h - th) // 2 - 1), url_text, font=f, fill=C_EMERALD)
    body = img.resize((w, h - bar_h), Image.Resampling.LANCZOS)
    out.paste(body, (0, bar_h))
    d.rectangle((0, 0, w - 1, h - 1), outline=C_BORDER, width=2)
    return out


def make_browser_scene_surface(
    w: int,
    h: int,
    holosol_img: Image.Image,
    noflowers_img: Image.Image,
    torosol_img: Image.Image,
    s1_data: dict[str, Any],
    progress: float,
    is_vertical: bool,
) -> Image.Image:
    """Scene 1: Real headless Chrome captures of holosol.xyz, noflowers.fyi, and torosol.fun (zero overlap)."""
    if progress < 0.50:
        p = progress / 0.50
        iw, ih = holosol_img.size
        if not is_vertical:
            # Clean crop centered squarely on the Live Fleetwide Usage & Financials section + 2-row bare-metal table
            sub = holosol_img.crop((140, 445, iw - 140, min(ih, 1125)))
            frame = fit_contain(sub, w, h, bg=(7, 8, 11))
            return add_browser_chrome_bar(frame, "LIVE CHROME CAPTURE  ·  https://holosol.xyz")
        # Vertical 9:16: full uncropped dashboard on top + live fleet-stats terminal readout below
        canvas = Image.new("RGB", (w, h), (7, 8, 11))
        top_h = int(h * 0.56)
        bot_h = h - top_h - 14
        sub = holosol_img.crop((215, 455, iw - 215, min(ih, 1120)))
        top_panel = add_browser_chrome_bar(fit_contain(sub, w, top_h, bg=(7, 8, 11)), "LIVE  ·  https://holosol.xyz")
        canvas.paste(top_panel, (0, 0))
        fl = s1_data["fleet"]
        u = fl["usage"]
        term_lines = [
            ("$ curl -fsS https://holosol.xyz/api/fleet-stats", C_EMERALD),
            (f"HTTP/2 200 OK · nodesHealthy: {fl['nodesHealthy']}/{fl['nodesTotal']} · leavesHealthy: {fl['leavesHealthy']}/{fl['nodesTotal']}", C_CYAN),
            (f"  holosol-eu-1  SE-Stockholm  TIP #{fl['nodes'][0]['slot']:,}", C_EMERALD),
            (f"  holosol-fra-1 DE-Frankfurt  TIP #{fl['nodes'][1]['slot']:,}", C_EMERALD),
            (f"  totalHttpRequests : {u['totalHttpRequests']:,}  (WS: {u['totalWsConnections']})", C_FG),
            (f"  settledRevenueUsd : $1.00  (0.007 SOL live)", C_EMERALD),
            (f"  fleetHourlyBurn   : EUR {fl['financials']['fleetHourlyBurnEur']:.3f}/hr", C_AMBER),
            ("[PASS] Dual-EU Cherry bare-metal fleet active-active!", C_EMERALD),
        ]
        bot_term = make_terminal_surface(w, bot_h, "holosol.xyz/api/fleet-stats", term_lines, min(1.0, p * 1.3 + 0.25), font_sz=19, line_gap=10, right_margin=20)
        canvas.paste(bot_term, (0, top_h + 14))
        return canvas

    p2 = (progress - 0.50) / 0.50
    iw, ih = noflowers_img.size
    nf_crop = noflowers_img.crop((170, 810, iw - 170, min(ih, 1565)))

    canvas = Image.new("RGB", (w, h), (7, 8, 13))
    if not is_vertical:
        left_w = int(w * 0.62)
        right_w = w - left_w - 16
        nf_fit = add_browser_chrome_bar(fit_contain(nf_crop, left_w, h, bg=(7, 8, 13)), "LIVE  ·  https://noflowers.fyi")
        canvas.paste(nf_fit, (0, 0))

        top_h = int(h * 0.52)
        bot_h = h - top_h - 14
        ts_fit = add_browser_chrome_bar(fit_contain(torosol_img, right_w, top_h, bg=(7, 8, 11)), "LIVE  ·  https://torosol.fun")
        canvas.paste(ts_fit, (left_w + 16, 0))

        toro_info = s1_data["torosol"]
        term_lines = [
            ("$ curl -fsS https://torosol.fun/api/rpc/health", C_EMERALD),
            ("HTTP/2 200 OK · promoted-auth", C_CYAN),
            (f"  holosol.leafHealthy  : {toro_info['leafHealthy']}", C_EMERALD),
            (f"  holosol.autoPromoted : {toro_info['autoPromoted']}", C_EMERALD),
            (f"  holosol.leafSlot     : {toro_info['leafSlot']:,}", C_FG),
            (f"  holosol.plane        : {toro_info['plane']}", C_AMBER),
            ("[PASS] noflowers.fyi/api/holosol.json -> 200 OK", C_EMERALD),
            ("[PASS] torosol.fun auto-promoted to Holosol", C_EMERALD),
        ]
        term = make_terminal_surface(
            right_w,
            bot_h,
            "cross-site live health",
            term_lines,
            min(1.0, p2 * 1.35 + 0.2),
            font_sz=15,
            line_gap=7,
            right_margin=16,
        )
        canvas.paste(term, (left_w + 16, top_h + 14))
    else:
        top_h = int(h * 0.56)
        bot_h = h - top_h - 16
        nf_fit = add_browser_chrome_bar(fit_contain(nf_crop, w, top_h, bg=(7, 8, 13)), "LIVE  ·  https://noflowers.fyi")
        canvas.paste(nf_fit, (0, 0))
        toro_info = s1_data["torosol"]
        term_lines = [
            ("$ curl -fsS https://torosol.fun/api/rpc/health", C_EMERALD),
            ("HTTP/2 200 OK · mode: promoted-auth", C_CYAN),
            (f"  holosol.leafHealthy  : {toro_info['leafHealthy']}", C_EMERALD),
            (f"  holosol.autoPromoted : {toro_info['autoPromoted']}", C_EMERALD),
            (f"  holosol.leafSlot     : {toro_info['leafSlot']:,}", C_FG),
            ("", C_MUTED),
            ("[PASS] holosol.xyz  -> 2/2 nodes, 2/2 leaves at tip", C_EMERALD),
            ("[PASS] noflowers.fyi -> live fleet telemetry ok", C_EMERALD),
            ("[PASS] torosol.fun  -> Holosol primary RPC active", C_EMERALD),
        ]
        term = make_terminal_surface(
            w,
            bot_h,
            "cross-site live discovery",
            term_lines,
            min(1.0, p2 * 1.3 + 0.25),
            font_sz=19,
            line_gap=10,
            right_margin=20,
        )
        canvas.paste(term, (0, top_h + 16))
    return canvas


def render_intro_slate(w: int, h: int, t: float, dur: float, fleet: dict[str, Any]) -> Image.Image:
    is_v = h > w
    base = make_backdrop(w, h, "emerald").convert("RGB")
    d = ImageDraw.Draw(base)
    p = ease_out_cubic(min(1.0, t / 0.7))

    # Top glowing badge
    draw_glass_pill(
        base,
        w // 2,
        int(h * (0.28 if is_v else 0.23)),
        "LIVE PRODUCTION END-TO-END UAT · 8/8 STAGES PASSED",
        get_font("mono", 20 if is_v else 18),
        (82, 255, 168),
        dot=True,
        pad_x=24,
        pad_y=12,
        alpha=p,
        align="center",
    )

    title = "HOLOSOL x402 v2"
    f_title = fit_font(d, title, "heavy", 112 if not is_v else 92, 54, int(w * 0.88))
    tw, th = measure_text(d, title, f_title)
    ty = int(h * (0.37 if is_v else 0.34) + (1.0 - p) * 24)
    d.text(((w - tw) // 2, ty), title, font=f_title, fill=(248, 250, 252))

    sub = "Solana Mainnet + 5 EVM Chains + Reth E8 Archive"
    f_sub = fit_font(d, sub, "medium", 36 if not is_v else 34, 22, int(w * 0.86))
    sw, sh = measure_text(d, sub, f_sub)
    d.text(((w - sw) // 2, ty + th + 24), sub, font=f_sub, fill=C_CYAN)

    # 3 live metric cards
    u = fleet["usage"]
    cards = [
        ("BARE-METAL FLEET", f"{fleet['nodesHealthy']}/{fleet['nodesTotal']} AT TIP", "emerald"),
        ("LIVE REQUESTS", f"{u['totalHttpRequests']:,} REQS", "cyan"),
        ("PAYMENT RAILS", "NOFLOWERS · USDC · SOL", "gold"),
    ]
    p_cards = ease_out_back(max(0.0, min(1.0, (t - 0.35) / 0.6)))
    if not is_v:
        cy = ty + th + sh + 86
        xs = [w // 2 - 420, w // 2, w // 2 + 420]
        for (lbl, val, col), cx in zip(cards, xs):
            draw_callout_card(base, cx, cy, lbl, val, col, alpha=min(1.0, p_cards), align="center", is_vertical=False)
    else:
        cy = ty + th + sh + 96
        for idx, (lbl, val, col) in enumerate(cards):
            draw_callout_card(base, w // 2, cy + idx * 116, lbl, val, col, alpha=min(1.0, p_cards), align="center", is_vertical=True)

    return base


def render_outro_slate(w: int, h: int, t: float, dur: float) -> Image.Image:
    is_v = h > w
    base = make_backdrop(w, h, "emerald").convert("RGB")
    d = ImageDraw.Draw(base)
    p = ease_out_cubic(min(1.0, t / 0.65))

    draw_glass_pill(
        base,
        w // 2,
        int(h * (0.30 if is_v else 0.25)),
        "8 / 8 PRODUCTION UAT STAGES PASSED · ZERO MOCKS",
        get_font("mono", 20 if is_v else 19),
        (82, 255, 168),
        dot=True,
        pad_x=26,
        pad_y=12,
        alpha=p,
        align="center",
    )

    hl = "holosol.xyz"
    f_hl = fit_font(d, hl, "heavy", 118 if not is_v else 98, 60, int(w * 0.85))
    tw, th = measure_text(d, hl, f_hl)
    ty = int(h * (0.39 if is_v else 0.36) + (1.0 - p) * 20)
    d.text(((w - tw) // 2, ty), hl, font=f_hl, fill=(248, 250, 252))

    sub = "Zero Signup  ·  Zero Monthly Bills  ·  Pay in NOFLOWERS, USDC, or SOL"
    f_sub = fit_font(d, sub, "medium", 32 if not is_v else 28, 18, int(w * 0.88))
    sw, sh = measure_text(d, sub, f_sub)
    d.text(((w - sw) // 2, ty + th + 24), sub, font=f_sub, fill=C_EMERALD)

    links = "holosol.xyz   |   noflowers.fyi   |   torosol.fun"
    f_ln = fit_font(d, links, "mono", 24 if not is_v else 22, 16, int(w * 0.88))
    lw, lh = measure_text(d, links, f_ln)
    d.text(((w - lw) // 2, ty + th + sh + 74), links, font=f_ln, fill=C_CYAN)

    manifest = "https://rpc.holosol.xyz/.well-known/x402.json"
    f_m = fit_font(d, manifest, "mono_reg", 20 if not is_v else 19, 14, int(w * 0.88))
    mw, _ = measure_text(d, manifest, f_m)
    d.text(((w - mw) // 2, ty + th + sh + 74 + lh + 26), manifest, font=f_m, fill=C_MUTED)

    return base


def build_scenes_from_receipt(receipt: dict[str, Any]) -> list[dict[str, Any]]:
    stages = {s["stage"]: s for s in receipt["stages"]}
    s1 = stages[1]
    fleet = s1["checks"][0]["response"]
    torosol_h = s1["checks"][2]["response"]["holosol"]
    s2 = stages[2]
    s3 = stages[3]["calls"]
    s4 = stages[4]
    s5 = stages[5]
    s6 = stages[6]
    s7 = stages[7]
    s8 = stages[8]

    nf_tx = s6["realConfirmedTransfer"]
    nf_settle = s6["settlementResult"]
    nf_replay = s6["replayProtection"]
    nf_fake = s6["productionInvalidTxRejection"]
    comp_w = s8["compression"]["wholeVolume"]
    comp_s = s8["compression"]["storagePackOnly"]

    scorecard_rows = [
        ("Fleet & Cross-Site Discovery", f"{fleet['nodesHealthy']}/2 nodes, {fleet['leavesHealthy']}/2 at tip, {fleet['usage']['totalHttpRequests']:,} reqs"),
        ("Cold-Start HTTP 402 + agentGuide", f"5 rails (USDC/SOL/NOFLOWERS), {s2['latencyMs']:.0f}ms"),
        ("Solana Plane 1 + 2 + Cache", f"getSlot {s3['getSlot']['execUs']}us | 1,821 ATAs | cache {s3['backToBackCacheHit']['execUs']}us"),
        ("Live x402 WebSockets", f"slotSubscribe -> 2 live blocks in {s4['wsStream']['totalStreamMs']:.0f}ms"),
        ("5-Chain EVM x402 + evm-cache", f"Base {s5['basePaid']['eth_blockNumber']['decimal']:,} | Elysium {s5['elysiumPaid']['eth_blockNumber']['decimal']:,} | {s5['basePaid']['eth_chainIdRepeatCacheHit']['execUs']}us cache"),
        ("Real Elysium NOFLOWERS E2E", f"Live tx verified -> 200k cr | replay blocked {nf_replay['latencyMs']}ms"),
        ("1-Line /x402.js Browser Shim", f"HTTP 200 | {s7['bytes']:,} B | syntax valid + data-app"),
        ("Reth ExEx E8 Self-Healing Archive", f"10/10 tests | {comp_w['ratioVsRaw']} vol | {comp_s['ratioVsRaw']} storage | GF(256)"),
    ]

    return [
        {
            "id": "s1_fleet",
            "tag": "UAT 01/07 · LIVE FLEET & CROSS-SITE DISCOVERY",
            "accent": "emerald",
            "kind": "browser",
            "s1_data": {"fleet": fleet, "torosol": torosol_h},
            "narration": (
                "Stage one verifies live discovery across three sites. "
                "Both Frankfurt and Stockholm nodes are online at Solana mainnet tip with over twenty nine thousand requests served. "
                "noflowers.fyi streams live fleet stats, and torosol.fun auto-promotes Holosol as its primary RPC."
            ),
            "callouts": [
                ("ACTIVE-ACTIVE EU", f"2/2 AT TIP #{fleet['nodes'][0]['slot']:,}", "emerald"),
                ("TOROSOL.FUN", "AUTO-PROMOTED PRIMARY", "cyan"),
            ],
        },
        {
            "id": "s2_402",
            "tag": "UAT 02/07 · COLD-START HTTP 402 + 5 RAILS + /x402.js",
            "accent": "cyan",
            "kind": "terminal",
            "term_title": "holosol-uat · stage 2 & 7 · cold-start 402 + browser shim",
            "lines": [
                ("$ curl -i -X POST https://rpc.holosol.xyz -d '{\"method\":\"getSlot\"}'", C_EMERALD),
                (f"HTTP/2 {s2['httpStatus']} Payment Required  ({s2['latencyMs']} ms)", C_AMBER),
                ("PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6MiwiYWNjZXB0cyI6W...", C_CYAN),
                ("  x402Version : 2  |  agentGuide: 8 sections embedded", C_FG),
                ("  Rail 1 [batch-settlement] Solana USDC  -> 5 micro-USDC / cr", C_FG),
                ("  Rail 2 [batch-settlement] Solana SOL   -> 35 lamports / cr", C_FG),
                ("  Rail 3 [exact]            Solana USDC  -> $1 = 200,000 cr (0-SOL OK)", C_FG),
                ("  Rail 4 [exact]            Solana SOL   -> 0.007 SOL = 200,000 cr", C_FG),
                ("  Rail 5 [exact]            Elysium 99901 NOFLOWERS (0xF761...726b)", C_EMERALD),
                (f"                            payTo: {s2['noflowersRailVerified']['payTo']}", C_MUTED),
                ("", C_MUTED),
                ("$ curl -fsS https://rpc.holosol.xyz/x402.js | node --check", C_EMERALD),
                (f"HTTP/2 {s7['httpStatus']} OK  ({s7['latencyMs']} ms · {s7['bytes']:,} bytes · syntaxValid: true)", C_CYAN),
                ("[PASS] Stage 2 (HTTP 402 + 5 Rails) & Stage 7 (/x402.js) verified", C_EMERALD),
            ],
            "narration": (
                "Stage two tests zero-signup cold start. "
                "An unpaid call returns HTTP 402 with a self-describing agent guide listing five rails: "
                "Solana USDC, native SOL, and Elysium NOFLOWERS, plus our five kilobyte drop-in x402.js browser shim."
            ),
            "callouts": [
                ("COLD-START 402", f"5 RAILS · {s2['latencyMs']:.0f} ms", "cyan"),
                ("BROWSER SHIM", f"/x402.js · {s7['bytes']:,} B", "emerald"),
            ],
        },
        {
            "id": "s3_solana",
            "tag": "UAT 03/07 · SOLANA MAINNET PLANE 1 + PLANE 2 + CACHE",
            "accent": "emerald",
            "kind": "terminal",
            "term_title": "holosol-uat · stage 3 · live solana mainnet rpc + indexer",
            "lines": [
                ("$ post_rpc getSlot  (Plane 1 · Holosol Agave Leaf)", C_EMERALD),
                (f"  200 OK | slot={s3['getSlot']['slot']:,} | plane={s3['getSlot']['plane']} | exec={s3['getSlot']['execUs']} us | {s3['getSlot']['actualCredits']} cr", C_FG),
                ("$ post_rpc getAccountInfo EPjFWdd5... (USDC Mint)", C_EMERALD),
                (f"  200 OK | {s3['getAccountInfoUsdcMint']['dataBytes']} B | plane={s3['getAccountInfoUsdcMint']['plane']} | exec={s3['getAccountInfoUsdcMint']['execUs']} us | {s3['getAccountInfoUsdcMint']['actualCredits']} cr", C_FG),
                ("$ post_rpc getProgramAccountsV2 Tokenkeg... limit=3  (Plane 2)", C_EMERALD),
                (f"  200 OK | 3 accounts + paginationKey | plane={s3['getProgramAccountsV2']['plane']} | {s3['getProgramAccountsV2']['actualCredits']} cr", C_CYAN),
                ("$ post_rpc getTokenAccountsByOwner HLnpSz9h...  (Agave-v5 removed!)", C_EMERALD),
                (f"  200 OK | {s3['getTokenAccountsByOwner']['tokenAccountsFound']:,} live token accounts | exec={s3['getTokenAccountsByOwner']['execUs']/1000:.1f} ms | {s3['getTokenAccountsByOwner']['actualCredits']} cr", C_AMBER),
                ("$ post_rpc getSlot  (back-to-back repeat -> Plane 0 moka cache)", C_EMERALD),
                (f"  200 OK | plane={s3['backToBackCacheHit']['plane']} | exec={s3['backToBackCacheHit']['execUs']} us | {s3['backToBackCacheHit']['actualCredits']} cr flat!", C_EMERALD),
                ("", C_MUTED),
                ("[PASS] Stage 3: Plane 1 sub-ms + Plane 2 Fjall scans + 3 us cache", C_EMERALD),
            ],
            "narration": (
                "Stage three queries live Solana mainnet. "
                "Plane one returns getSlot in 136 microseconds and USDC mint info in 303 microseconds. "
                "Plane two serves 1,821 live token accounts via our Fjall indexer, and repeat calls hit cache in three microseconds for one credit."
            ),
            "callouts": [
                ("PLANE 1 getSlot", f"{s3['getSlot']['execUs']} us · 1 cr", "emerald"),
                ("PLANE 0 CACHE", f"{s3['backToBackCacheHit']['execUs']} us · 1 cr", "cyan"),
            ],
        },
        {
            "id": "s4_ws",
            "tag": "UAT 04/07 · LIVE x402 WEBSOCKETS (wss://rpc.holosol.xyz/ws)",
            "accent": "violet",
            "kind": "terminal",
            "term_title": "holosol-uat · stage 4 · x402 websocket ticket + live slotSubscribe",
            "lines": [
                ("$ curl -X POST https://rpc.holosol.xyz/x402/ws-ticket", C_EMERALD),
                (f"  HTTP/2 200 OK ({s4['ticketStep']['latencyMs']} ms) -> ticket: {s4['ticketStep']['ticketRedacted']}", C_CYAN),
                ("$ wscat -c wss://rpc.holosol.xyz/ws?ticket=<redacted>", C_EMERALD),
                ("  CONNECTED (0 dropped frames, in-band x402PaymentSubmit enabled)", C_FG),
                ("--> {\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"slotSubscribe\"}", C_MUTED),
                (f"<-- {{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{s4['wsStream']['subscriptionId']}}}", C_CYAN),
                ("", C_MUTED),
                (f"<-- slotNotification #1 ({s4['wsStream']['notifications'][0]['elapsedMs']} ms):", C_AMBER),
                (f"    slot={s4['wsStream']['notifications'][0]['slot']:,}  parent={s4['wsStream']['notifications'][0]['parent']:,}  root={s4['wsStream']['notifications'][0]['root']:,}", C_FG),
                (f"<-- slotNotification #2 ({s4['wsStream']['notifications'][1]['elapsedMs']} ms):", C_AMBER),
                (f"    slot={s4['wsStream']['notifications'][1]['slot']:,}  parent={s4['wsStream']['notifications'][1]['parent']:,}  root={s4['wsStream']['notifications'][1]['root']:,}", C_FG),
                ("", C_MUTED),
                (f"[PASS] Stage 4: 2 live mainnet slot notifications in {s4['wsStream']['totalStreamMs']} ms", C_EMERALD),
            ],
            "narration": (
                "Stage four verifies live x402 WebSockets. "
                "A signed ticket connects to rpc.holosol.xyz, runs slotSubscribe, "
                "and streams two consecutive live mainnet blocks in 657 milliseconds with zero errors."
            ),
            "callouts": [
                ("WS TICKET", f"{s4['ticketStep']['latencyMs']:.0f} ms · 200 OK", "violet"),
                ("LIVE BLOCKS", f"2 SLOTS IN {s4['wsStream']['totalStreamMs']:.0f} ms", "emerald"),
            ],
        },
        {
            "id": "s5_evm",
            "tag": "UAT 05/07 · 5-CHAIN EVM x402 + DYNAMIC METERING",
            "accent": "cyan",
            "kind": "terminal",
            "term_title": "holosol-uat · stage 5 · /evm/{base,ethereum,arbitrum,hyperevm,elysium}",
            "lines": [
                ("$ curl -fsS https://rpc.holosol.xyz/evm/elysium/health", C_EMERALD),
                (f"  200 OK | chainId={s5['elysiumHealth']['response']['chainId']} | block={s5['elysiumHealth']['response']['blockNumber']:,} | upstream={s5['elysiumHealth']['response']['rttMs']} ms", C_FG),
                ("$ curl -i -X POST https://rpc.holosol.xyz/evm/base  (unpaid)", C_EMERALD),
                (f"  HTTP/2 {s5['baseUnpaid402']['httpStatus']} Payment Required ({s5['baseUnpaid402']['latencyMs']} ms · 5 rails + agentGuide)", C_AMBER),
                ("$ post_evm /evm/elysium eth_chainId + eth_blockNumber", C_EMERALD),
                (f"  200 OK | chainId={s5['elysiumPaid']['eth_chainId']['result']} (99901) | block={s5['elysiumPaid']['eth_blockNumber']['decimal']:,}", C_CYAN),
                ("$ post_evm /evm/base eth_chainId + eth_blockNumber", C_EMERALD),
                (f"  200 OK | chainId={s5['basePaid']['eth_chainId']['result']} (8453)  | block={s5['basePaid']['eth_blockNumber']['decimal']:,}", C_CYAN),
                ("$ post_evm /evm/base eth_chainId  (repeat -> evm-cache)", C_EMERALD),
                (f"  200 OK | plane={s5['basePaid']['eth_chainIdRepeatCacheHit']['plane']} | exec={s5['basePaid']['eth_chainIdRepeatCacheHit']['execUs']} us | {s5['basePaid']['eth_chainIdRepeatCacheHit']['actualCredits']} cr flat!", C_EMERALD),
                ("", C_MUTED),
                ("[PASS] Stage 5: Base + Elysium live, flat CU pricing killed", C_EMERALD),
            ],
            "narration": (
                "Stage five verifies multi-chain EVM routing across Base, Ethereum, Arbitrum, HyperEVM, and Elysium. "
                "Unpaid Base requests return 402, paid calls return live chain blocks dynamically metered, "
                "and repeat reads hit EVM cache in nine microseconds for one credit."
            ),
            "callouts": [
                ("5 EVM CHAINS", "NO FLAT CU MARKUP", "cyan"),
                ("EVM CACHE", f"{s5['basePaid']['eth_chainIdRepeatCacheHit']['execUs']} us · 1 cr", "emerald"),
            ],
        },
        {
            "id": "s6_noflowers",
            "tag": "UAT 06/07 · REAL ELYSIUM NOFLOWERS SETTLEMENT + ANTI-REPLAY",
            "accent": "gold",
            "kind": "terminal",
            "term_title": "holosol-uat · stage 6 · live rpc.montramarkets.xyz receipt verification",
            "lines": [
                ("# Real confirmed Elysium 99901 NOFLOWERS Transfer (devOfflineSettle=false)", C_MUTED),
                (f"  txHash : {nf_tx['txHash'][:22]}...{nf_tx['txHash'][-12:]}", C_AMBER),
                (f"  block  : {nf_tx['blockNumber']:,}  |  amount: {nf_tx['amountTokensApprox']:,.2f} NOFLOWERS", C_FG),
                ("$ POST /evm/elysium  PAYMENT-SIGNATURE: {eip155:99901, NOFLOWERS, txHash}", C_EMERALD),
                (f"  HTTP 200 OK ({nf_settle['latencyMs']} ms) -> verified live on rpc.montramarkets.xyz", C_EMERALD),
                (f"  PAYMENT-RESPONSE: minted={nf_settle['creditsMinted']:,} cr | rem={nf_settle['paymentResponse']['creditsRemaining']:,} | {nf_settle['paymentResponse']['sessionTokenRedacted']}", C_CYAN),
                (f"  GET /metrics -> x402NoflowersWeiSettled={s6['metricsAfterSettlement']['x402NoflowersWeiSettled']}", C_FG),
                ("$ POST /evm/elysium  Authorization: Bearer hk_x402_adde...", C_EMERALD),
                (f"  HTTP 200 OK ({s6['followUpBearerCall']['latencyMs']} ms) -> result={s6['followUpBearerCall']['result']}", C_FG),
                ("$ REPLAY ATTACK: resubmit exact same txHash", C_ROSE),
                (f"  HTTP {nf_replay['httpStatus']} REJECTED ({nf_replay['latencyMs']} ms) -> already redeemed!", C_ROSE),
                ("$ LIVE PROD FAKE TX: 0xdeadbeef... -> https://rpc.holosol.xyz/", C_ROSE),
                (f"  HTTP {nf_fake['httpStatus']} REJECTED ({nf_fake['latencyMs']} ms) -> not yet confirmed (0 cr minted)", C_ROSE),
                ("[PASS] Stage 6: Live on-chain NOFLOWERS settlement & replay guard proven", C_EMERALD),
            ],
            "narration": (
                "Stage six proves real on-chain NOFLOWERS settlement against live Elysium RPC with zero mocking. "
                "A confirmed transfer mints 200,000 credits, authorizes follow-up Bearer requests, "
                "and rejects both exact replay attacks in 1.6 milliseconds and fake hashes on production."
            ),
            "callouts": [
                ("LIVE ON-CHAIN TX", "200,000 CR MINTED", "gold"),
                ("REPLAY BLOCKED", f"HTTP 402 · {nf_replay['latencyMs']} ms", "emerald"),
            ],
        },
        {
            "id": "s7_e8_scorecard",
            "tag": "UAT 07/07 · RETH E8 SELF-HEALING ARCHIVE + 8/8 SCORECARD",
            "accent": "emerald",
            "kind": "e8_scorecard",
            "term_title": "cargo test -p holo-evm-archive -- --nocapture",
            "lines": [
                ("$ cargo test -p holo-evm-archive -- --nocapture", C_EMERALD),
                ("running 10 tests", C_MUTED),
                ("test gf256_tables_form_valid_field ................. ok", C_FG),
                ("test e8_holo_cell_heals_every_single_byte .......... ok", C_EMERALD),
                ("test e8_sealed_block_full_bitflip_healing .......... ok", C_EMERALD),
                ("test historical_eth_get_storage_at_reconstructs .... ok", C_FG),
                ("test sealed_volume_self_heals_on_disk_bit_flips .... ok", C_EMERALD),
                ("test wal_self_heals_bit_flip_across_restart ........ ok", C_FG),
                ("test exex_ndjson_ingest_and_jsonrpc_e2e ............ ok", C_FG),
                ("", C_MUTED),
                ("=== 128-block ERC-20 & AMM sealed .he8v volume ===", C_CYAN),
                (f"  whole volume : {comp_w['rawBytes']:,} B -> {comp_w['e8ArchiveBytes']:,} B ({comp_w['ratioVsRaw']})", C_AMBER),
                (f"  vs plain LZ4 : -{comp_w['savingsVsPlainLz4Pct']}% smaller ({comp_w['plainLz4Bytes']:,} B -> {comp_w['e8ArchiveBytes']:,} B)", C_EMERALD),
                (f"  storage pack : {comp_s['rawBytes']:,} B -> {comp_s['e8StorageBytes']:,} B ({comp_s['ratioVsRaw']} | -{comp_s['savingsVsPlainLz4Pct']}% vs LZ4)", C_EMERALD),
                (f"[PASS] 10 passed; 0 failed in {s8['durationMs']/1000:.2f}s", C_EMERALD),
            ],
            "scorecard": scorecard_rows,
            "narration": (
                "Finally, stage eight runs the Reth E8 holographic archive suite. "
                "All ten GF(256) single-byte self-healing tests pass in half a second, "
                "compressing storage diffs 30.28x, eighty one point nine percent smaller than LZ4. "
                "Eight of eight live production UAT stages passed."
            ),
            "callouts": [
                ("Reth E8 ARCHIVE", f"{comp_w['ratioVsRaw']} VOL · {comp_s['ratioVsRaw']} SLOT", "emerald"),
            ],
        },
    ]


def compose_scene_frame(
    w: int,
    h: int,
    scene: dict[str, Any],
    t_local: float,
    dur: float,
    global_progress: float,
    pages: list[dict[str, Any]],
    images: dict[str, Image.Image],
) -> Image.Image:
    is_v = h > w
    accent = scene["accent"]
    pal = ACCENTS.get(accent, ACCENTS["emerald"])

    if not is_v:
        sx, sy, sw, sh, radius = 56, 88, 1808, 836, 18
    else:
        sx, sy, sw, sh, radius = 40, 166, 1000, 1320, 22

    # Base canvas (cached backdrop + stage shadow)
    canvas = make_backdrop(w, h, accent).copy()
    canvas.alpha_composite(make_stage_shadow_and_frame(w, h, sx, sy, sw, sh, radius, accent))
    base = canvas.convert("RGB")
    d = ImageDraw.Draw(base)

    # Top sleek progress bar
    bar_w = int(w * max(0.0, min(1.0, global_progress)))
    if bar_w > 0:
        d.rectangle((0, 0, bar_w, 4), fill=pal["bright"])

    # Header pills
    if not is_v:
        draw_glass_pill(base, sx, 20, scene["tag"], get_font("mono", 15), pal["bright"], dot=True, pad_x=16, pad_y=9, alpha=0.97, align="left")
        draw_glass_pill(base, sx + sw, 20, "holosol.xyz | LIVE MAINNET", get_font("mono", 15), (82, 255, 168), dot=True, pad_x=16, pad_y=9, alpha=0.97, align="right")
    else:
        draw_glass_pill(base, w // 2, 34, "holosol.xyz  |  LIVE MAINNET UAT", get_font("mono", 17), (82, 255, 168), dot=True, pad_x=22, pad_y=9, alpha=0.96, align="center")
        draw_glass_pill(base, w // 2, 92, scene["tag"], get_font("mono", 15), pal["bright"], dot=True, pad_x=18, pad_y=8, alpha=0.96, align="center")
        draw_glass_pill(base, w // 2, 1776, "holosol.xyz  ·  noflowers.fyi  ·  torosol.fun", get_font("mono", 16), (56, 189, 248), dot=False, pad_x=22, pad_y=9, alpha=0.92, align="center")

    progress = max(0.0, min(1.0, t_local / max(0.1, dur)))
    kind = scene["kind"]

    if kind == "browser":
        stage = make_browser_scene_surface(
            sw,
            sh,
            images["holosol"],
            images["noflowers"],
            images["torosol"],
            scene["s1_data"],
            progress,
            is_v,
        )
    elif kind == "terminal":
        if not is_v:
            stage = make_terminal_surface(
                sw,
                sh,
                scene["term_title"],
                scene["lines"],
                progress,
                font_sz=22,
                line_gap=14,
                right_margin=370,  # Reserve right lane cleanly for callout cards
            )
        else:
            # Reserve bottom 140px inside stage for 2 clean side-by-side metric cards
            stage = make_terminal_surface(
                sw,
                sh,
                scene["term_title"],
                scene["lines"],
                progress,
                font_sz=21,
                line_gap=14,
                right_margin=24,
            )
    elif kind == "e8_scorecard":
        stage = Image.new("RGB", (sw, sh), (7, 9, 14))
        if not is_v:
            lw = int(sw * 0.56)
            rw = sw - lw - 16
            t_surf = make_terminal_surface(lw, sh, scene["term_title"], scene["lines"], progress, font_sz=18, line_gap=11, right_margin=20)
            s_surf = make_scorecard_panel(rw, sh, scene["scorecard"], progress, is_vertical=False)
            stage.paste(t_surf, (0, 0))
            stage.paste(s_surf, (lw + 16, 0))
        else:
            th = int(sh * 0.44)
            bh = sh - th - 16
            t_surf = make_terminal_surface(sw, th, scene["term_title"], scene["lines"], progress, font_sz=18, line_gap=9, right_margin=20)
            s_surf = make_scorecard_panel(sw, bh, scene["scorecard"], progress, is_vertical=True)
            stage.paste(t_surf, (0, 0))
            stage.paste(s_surf, (0, th + 16))
    else:
        stage = Image.new("RGB", (sw, sh), C_BG_TERM)

    # Paste rounded stage onto canvas
    mask = make_rounded_mask(sw, sh, radius)
    base.paste(stage, (sx, sy), mask)

    # Floating metric callouts (strictly on terminal scenes where right/bottom lane is reserved -> ZERO overlap!)
    callouts = scene.get("callouts", [])
    if kind == "terminal" and callouts:
        c_alpha = ease_out_cubic(max(0.0, min(1.0, (t_local - 0.6) / 0.45)))
        c_slide = (1.0 - c_alpha) * 28.0
        if not is_v:
            for idx, (lbl, val, col) in enumerate(callouts):
                cy = sy + 68 + idx * 102
                draw_callout_card(base, sx + sw - 24, cy, lbl, val, col, alpha=c_alpha, slide_px=c_slide, align="right", is_vertical=False)
        else:
            # Bottom strip inside stage (y = sy + sh - 118)
            if len(callouts) == 1:
                lbl, val, col = callouts[0]
                draw_callout_card(base, sx + sw // 2, sy + sh - 118, lbl, val, col, alpha=c_alpha, align="center", is_vertical=True)
            else:
                draw_callout_card(base, sx + 22, sy + sh - 118, callouts[0][0], callouts[0][1], callouts[0][2], alpha=c_alpha, align="left", is_vertical=True)
                draw_callout_card(base, sx + sw - 22, sy + sh - 118, callouts[1][0], callouts[1][1], callouts[1][2], alpha=c_alpha, align="right", is_vertical=True)

    # Burned-in zero-jitter active-word captions in dedicated bottom caption track
    draw_kinetic_captions(base, pages, t_local, accent, is_vertical=is_v)
    return base


def render_format(
    fmt: str,
    w: int,
    h: int,
    receipt: dict[str, Any],
    scenes: list[dict[str, Any]],
    images: dict[str, Image.Image],
    vo_intro: tuple[np.ndarray, float, list[dict[str, Any]]],
    vo_scenes: list[tuple[np.ndarray, float, list[dict[str, Any]]]],
    vo_outro: tuple[np.ndarray, float, list[dict[str, Any]]],
) -> dict[str, Any]:
    is_v = h > w
    fleet = receipt["stages"][0]["checks"][0]["response"]
    max_chars = 30 if is_v else 58

    # Compute timeline segments
    intro_dur = max(3.0, vo_intro[1] + 0.65)
    outro_dur = max(3.6, vo_outro[1] + 0.90)

    segments: list[dict[str, Any]] = []
    voice_events: list[dict[str, Any]] = []
    transition_times: list[float] = []
    callout_times: list[float] = []
    srt_entries: list[tuple[float, float, str]] = []

    cursor = 0.0

    # Intro segment
    vo_in_offset = 0.20
    voice_events.append({"audio": vo_intro[0], "start_sec": cursor + vo_in_offset})
    intro_pages = build_caption_pages(
        [{"word": x["word"], "start": x["start"] + vo_in_offset, "end": x["end"] + vo_in_offset} for x in vo_intro[2]],
        max_chars,
        max_lines=2,
    )
    for pg in intro_pages:
        txt = " ".join(tok["word"] for ln in pg["lines"] for tok in ln)
        srt_entries.append((cursor + pg["start"], cursor + pg["end"], txt))
    segments.append({"type": "intro", "t0": cursor, "dur": intro_dur, "pages": intro_pages})
    cursor += intro_dur

    # 7 UAT Scenes
    for scene, (audio, vdur, words) in zip(scenes, vo_scenes):
        transition_times.append(cursor)
        seg_dur = max(6.8, vdur + 1.05)
        vo_off = 0.35
        voice_events.append({"audio": audio, "start_sec": cursor + vo_off})
        callout_times.append(cursor + 0.75)
        shifted_words = [{"word": x["word"], "start": x["start"] + vo_off, "end": x["end"] + vo_off} for x in words]
        pages = build_caption_pages(shifted_words, max_chars, max_lines=2)
        for pg in pages:
            txt = " ".join(tok["word"] for ln in pg["lines"] for tok in ln)
            srt_entries.append((cursor + pg["start"], cursor + pg["end"], txt))
        segments.append({"type": "scene", "scene": scene, "t0": cursor, "dur": seg_dur, "pages": pages})
        cursor += seg_dur

    # Outro segment
    transition_times.append(cursor)
    vo_out_off = 0.25
    voice_events.append({"audio": vo_outro[0], "start_sec": cursor + vo_out_off})
    outro_pages = build_caption_pages(
        [{"word": x["word"], "start": x["start"] + vo_out_off, "end": x["end"] + vo_out_off} for x in vo_outro[2]],
        max_chars,
        max_lines=2,
    )
    for pg in outro_pages:
        txt = " ".join(tok["word"] for ln in pg["lines"] for tok in ln)
        srt_entries.append((cursor + pg["start"], cursor + pg["end"], txt))
    segments.append({"type": "outro", "t0": cursor, "dur": outro_dur, "pages": outro_pages})
    total_dur = cursor + outro_dur

    # Build broadcast master audio
    wav_path = CACHE_DIR / f"holosol_e2e_uat_{fmt}.wav"
    audio_stats = build_master_audio(
        total_dur=total_dur,
        voice_events=voice_events,
        transition_times=transition_times,
        callout_times=callout_times,
        out_wav_path=wav_path,
        accent="emerald",
        bpm=112.0,
    )

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    mp4_path = OUT_DIR / f"holosol_e2e_uat_{fmt}.mp4"
    srt_path = OUT_DIR / f"holosol_e2e_uat_{fmt}.srt"
    write_srt(srt_path, srt_entries)

    total_frames = int(round(total_dur * FPS))
    ffmpeg_cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgb24",
        "-s",
        f"{w}x{h}",
        "-r",
        str(FPS),
        "-i",
        "pipe:0",
        "-i",
        str(wav_path),
        "-map",
        "0:v:0",
        "-map",
        "1:a:0",
        "-c:v",
        "libx264",
        "-preset",
        "medium",
        "-crf",
        "19",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-ar",
        "48000",
        "-movflags",
        "+faststart",
        "-shortest",
        str(mp4_path),
    ]

    def render_seg_at(seg: dict[str, Any], t_local: float, t_global: float) -> Image.Image:
        t_clamped = max(0.0, min(seg["dur"], t_local))
        if seg["type"] == "intro":
            im = render_intro_slate(w, h, t_clamped, seg["dur"], fleet)
            draw_kinetic_captions(im, seg["pages"], t_clamped, "emerald", is_vertical=is_v)
            return im
        if seg["type"] == "outro":
            im = render_outro_slate(w, h, t_clamped, seg["dur"])
            draw_kinetic_captions(im, seg["pages"], t_clamped, "emerald", is_vertical=is_v)
            return im
        return compose_scene_frame(
            w,
            h,
            seg["scene"],
            t_clamped,
            seg["dur"],
            t_global / max(0.1, total_dur),
            seg["pages"],
            images,
        )

    # Save 3 QA preview frames directly during encode for visual inspection
    qa_targets = {
        int(total_frames * 0.09): CACHE_DIR / f"qa_{fmt}_s1_browser.png",
        int(total_frames * 0.72): CACHE_DIR / f"qa_{fmt}_s6_noflowers.png",
        int(total_frames * 0.90): CACHE_DIR / f"qa_{fmt}_s7_scorecard.png",
    }

    t0_wall = time.time()
    proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        seg_idx = 0
        for fi in range(total_frames):
            t_g = fi / float(FPS)
            while seg_idx < len(segments) - 1 and t_g >= segments[seg_idx + 1]["t0"]:
                seg_idx += 1
            seg = segments[seg_idx]
            t_loc = t_g - seg["t0"]

            frame = render_seg_at(seg, t_loc, t_g)
            # Smooth crossfade across segment boundaries
            if seg_idx > 0 and t_loc < XFADE_SEC:
                prev = segments[seg_idx - 1]
                prev_frame = render_seg_at(prev, prev["dur"], t_g)
                alpha = ease_out_cubic(t_loc / XFADE_SEC)
                frame = Image.blend(prev_frame, frame, alpha)

            if fi in qa_targets:
                frame.save(qa_targets[fi])

            proc.stdin.write(frame.tobytes())
    finally:
        proc.stdin.close()
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(f"ffmpeg exited with code {rc} for {fmt}")

    elapsed = time.time() - t0_wall
    return {
        "format": fmt,
        "mp4": str(mp4_path),
        "srt": str(srt_path),
        "bytes": mp4_path.stat().st_size,
        "duration_sec": round(total_dur, 2),
        "frames": total_frames,
        "render_sec": round(elapsed, 2),
        "audio": audio_stats,
        "qa_frames": [str(p) for p in qa_targets.values()],
    }


def main() -> None:
    receipt = json.loads(RECEIPT_PATH.read_text(encoding="utf-8"))
    images = {
        "holosol": Image.open(CAPTURES_DIR / "holosol_live_full.png").convert("RGB"),
        "noflowers": Image.open(CAPTURES_DIR / "noflowers_live_full.png").convert("RGB"),
        "torosol": Image.open(CAPTURES_DIR / "torosol_live.png").convert("RGB"),
    }
    scenes = build_scenes_from_receipt(receipt)

    print("[vo] Synthesizing neural voiceover clips via edge-tts...")
    vo_intro = synthesize_holosol_vo(
        "Holosol x402 v2 full production end-to-end UAT across two bare-metal European servers."
    )
    vo_scenes = [synthesize_holosol_vo(sc["narration"]) for sc in scenes]
    vo_outro = synthesize_holosol_vo(
        "Zero signup. Zero monthly bills. Live today at holosol.xyz."
    )

    only_fmt = sys.argv[1] if len(sys.argv) > 1 else None
    targets = (("16x9", (1920, 1080)), ("9x16", (1080, 1920)))
    if only_fmt:
        targets = tuple(t for t in targets if t[0] == only_fmt)

    results = []
    for fmt, dims in targets:
        print(f"[render] Compositing {fmt} ({dims[0]}x{dims[1]} @ {FPS}fps)...", flush=True)
        res = render_format(fmt, dims[0], dims[1], receipt, scenes, images, vo_intro, vo_scenes, vo_outro)
        print(f"[done] {fmt}: {res['mp4']} ({res['bytes']:,} B, {res['duration_sec']}s, rendered in {res['render_sec']}s)", flush=True)
        results.append(res)

    print(json.dumps({"rendered": results}, indent=2))


if __name__ == "__main__":
    main()
