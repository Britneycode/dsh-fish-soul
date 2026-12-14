#!/usr/bin/env python3
"""MimicWX 语音发送：点录音 → 播放音频 → 立刻点发送
用法: send_voice.py <wav> [to_name]
"""
import subprocess, time, os, sys, re

SCALE = 1.25
OFF = (14, 14)
WECHAT_WIN = "132120593"

def atspi_out():
    r = subprocess.run(["/usr/bin/python3","/tmp/allbtns.py"], capture_output=True, text=True, timeout=60,
        env={**os.environ,"DISPLAY":":0","DBUS_SESSION_BUS_ADDRESS":"unix:path=/run/user/1000/bus"})
    return r.stdout

def find_phys(name):
    m = re.search(r"button \| " + re.escape(name) + r" \| (\d+),(\d+) (\d+)x(\d+)", atspi_out())
    if not m: return None
    x,y,w,h = map(int, m.groups())
    return int((x+w//2)*SCALE+OFF[0]), int((y+h//2)*SCALE+OFF[1])

def main():
    wav = sys.argv[1] if len(sys.argv)>1 else "/tmp/tts.wav"
    subprocess.run(["xdotool","windowactivate",WECHAT_WIN], env=os.environ); time.sleep(0.8)

    btn = find_phys("发语音")
    if not btn: print("ERR no 发语音"); return 2
    print("1) 发语音 @", btn, flush=True)
    subprocess.run(["xdotool","mousemove",str(btn[0]),str(btn[1])], env=os.environ); time.sleep(0.3)
    subprocess.run(["xdotool","click","1"], env=os.environ)
    time.sleep(2.0)   # 等录音真正启动(1.5s 后微信才显示录音条)

    print("2) 播放音频", flush=True)
    subprocess.run(["paplay","--device=virtmic_sink",wav], env=os.environ, timeout=120)

    print("3) 立刻点发送", flush=True)
    time.sleep(0.8)   # 让最后一段音频进入录音缓冲
    subprocess.run(["xdotool","mousemove","1484","857"], env=os.environ); time.sleep(0.25)
    subprocess.run(["xdotool","click","1"], env=os.environ)
    time.sleep(2.5)
    print("DONE", flush=True)
    return 0

if __name__ == "__main__":
    sys.exit(main())
