#!/usr/bin/env python3
"""MimicWX voice sending helper: click record -> play audio into virtual mic -> click send.

Usage: send_voice.py <audio_file>

Environment overrides:
  WX_WIN_ID            Explicit X11 window ID (auto-discovered via xdotool if unset)
  WX_VOICE_SCALE       HiDPI logical-to-physical scale factor (default: 1.0)
  WX_VOICE_OFFSET_X    Physical X offset after scaling (default: 0)
  WX_VOICE_OFFSET_Y    Physical Y offset after scaling (default: 0)
  WX_VIRTMIC_SINK      PulseAudio/PipeWire null-sink name (default: virtmic_sink)
  WX_RECORD_BTN_NAME   AT-SPI button label to start voice recording (default: 发语音)
  WX_SEND_BTN_NAME     AT-SPI button label to send voice recording (default: 发送)
  WX_CANCEL_BTN_NAME   AT-SPI button label to cancel recording on error (default: 取消)
  WX_SEND_BTN_POS      Optional fallback "x,y" screen coordinate if send button lookup fails
"""

import os
import signal
import subprocess
import sys
import tempfile
import time


def is_wav_file(path):
    with open(path, "rb") as f:
        hdr = f.read(12)
    return len(hdr) == 12 and hdr[:4] == b"RIFF" and hdr[8:12] == b"WAVE"


def ensure_wav(src_path, tmp_dir):
    if is_wav_file(src_path):
        return src_path
    out_wav = os.path.join(tmp_dir, "converted.wav")
    subprocess.run(
        ["ffmpeg", "-y", "-v", "error", "-i", src_path, "-ar", "48000", "-ac", "1", "-f", "wav", out_wav],
        check=True,
        timeout=60,
    )
    return out_wav


def find_wechat_window(env):
    explicit = env.get("WX_WIN_ID", "").strip()
    if explicit:
        return explicit
    for query in (["--onlyvisible", "--class", "wechat"], ["--onlyvisible", "--name", "微信"]):
        r = subprocess.run(["xdotool", "search", *query], capture_output=True, text=True, env=env, timeout=10)
        lines = [line.strip() for line in r.stdout.splitlines() if line.strip().isdigit()]
        if lines:
            return lines[0]
    raise RuntimeError("unable to locate visible WeChat X11 window (set WX_WIN_ID to override)")


def find_button_phys(target_names, scale, off_x, off_y):
    import pyatspi

    desktop = pyatspi.Registry.getDesktop(0)
    names = set(target_names)
    queue = []
    for app in desktop:
        if app and "wechat" in (app.name or "").lower():
            queue.append((app, 0))
    if not queue:
        queue = [(app, 0) for app in desktop if app]

    visited = 0
    while queue and visited < 1500:
        node, depth = queue.pop(0)
        visited += 1
        try:
            role = node.getRoleName()
            name = (node.name or "").strip()
            if role == "push button" and name in names:
                ext = node.queryComponent().getExtents(pyatspi.DESKTOP_COORDS)
                if ext.width > 0 and ext.height > 0:
                    cx = ext.x + ext.width / 2.0
                    cy = ext.y + ext.height / 2.0
                    return int(cx * scale + off_x), int(cy * scale + off_y)
        except Exception:
            pass
        if depth < 14:
            try:
                for i in range(min(node.childCount, 40)):
                    child = node.getChildAtIndex(i)
                    if child is not None:
                        queue.append((child, depth + 1))
            except Exception:
                pass
    return None


def click_xy(x, y, env):
    subprocess.run(["xdotool", "mousemove", str(x), str(y)], check=True, env=env, timeout=10)
    time.sleep(0.25)
    subprocess.run(["xdotool", "click", "1"], check=True, env=env, timeout=10)


def parse_pos(raw):
    if not raw:
        return None
    parts = [p.strip() for p in raw.split(",")]
    if len(parts) != 2:
        return None
    try:
        return int(parts[0]), int(parts[1])
    except ValueError:
        return None


def cancel_recording(cancel_name, scale, off_x, off_y, env):
    pos = find_button_phys([cancel_name, "✕"], scale, off_x, off_y)
    if pos:
        click_xy(pos[0], pos[1], env)
        return
    subprocess.run(["xdotool", "key", "Escape"], check=False, env=env, timeout=10)


def main():
    if len(sys.argv) < 2 or not sys.argv[1]:
        print("usage: send_voice.py <audio_file>", file=sys.stderr)
        return 2

    src_audio = sys.argv[1]
    if not os.path.isfile(src_audio):
        print(f"ERR missing audio file: {src_audio}", file=sys.stderr)
        return 2

    env = dict(os.environ)
    env.setdefault("DISPLAY", ":0")
    scale = float(env.get("WX_VOICE_SCALE", "1.0"))
    off_x = int(env.get("WX_VOICE_OFFSET_X", "0"))
    off_y = int(env.get("WX_VOICE_OFFSET_Y", "0"))
    sink = env.get("WX_VIRTMIC_SINK", "virtmic_sink")
    rec_btn_name = env.get("WX_RECORD_BTN_NAME", "发语音")
    send_btn_name = env.get("WX_SEND_BTN_NAME", "发送")
    cancel_btn_name = env.get("WX_CANCEL_BTN_NAME", "取消")
    fallback_send_pos = parse_pos(env.get("WX_SEND_BTN_POS", ""))

    recording_active = False

    def handle_sigterm(_signum, _frame):
        raise SystemExit(143) if not recording_active else RuntimeError("SIGTERM received while recording")

    prev_sigterm = signal.signal(signal.SIGTERM, handle_sigterm)
    try:
        with tempfile.TemporaryDirectory(prefix="wx-voice-wav-") as tmp_dir:
            wav_path = ensure_wav(src_audio, tmp_dir)

            win_id = find_wechat_window(env)
            subprocess.run(["xdotool", "windowactivate", win_id], check=True, env=env, timeout=10)
            time.sleep(0.8)

            rec_btn = find_button_phys([rec_btn_name], scale, off_x, off_y)
            if not rec_btn:
                print(f"ERR no {rec_btn_name} button found", file=sys.stderr)
                return 2

            print("1) start recording @", rec_btn, flush=True)
            click_xy(rec_btn[0], rec_btn[1], env)
            recording_active = True
            time.sleep(2.0)

            try:
                print("2) play audio", flush=True)
                subprocess.run(["paplay", f"--device={sink}", wav_path], check=True, env=env, timeout=120)
                time.sleep(0.8)

                send_btn = find_button_phys([send_btn_name, "发送语音"], scale, off_x, off_y) or fallback_send_pos
                if not send_btn:
                    raise RuntimeError(f"no {send_btn_name} button found after recording (set WX_SEND_BTN_POS if needed)")

                print("3) send @", send_btn, flush=True)
                click_xy(send_btn[0], send_btn[1], env)
                recording_active = False
                time.sleep(1.5)
            except BaseException as exc:
                print(f"ERR playback/send aborted: {exc}", file=sys.stderr)
                try:
                    cancel_recording(cancel_btn_name, scale, off_x, off_y, env)
                except Exception:
                    pass
                return 1
    finally:
        signal.signal(signal.SIGTERM, prev_sigterm)

    print("DONE", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
