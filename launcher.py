import subprocess
import threading
import webbrowser
import pystray
from PIL import Image, ImageDraw
import tkinter as tk
from tkinter import messagebox
import sys
import os
import shutil
import queue
import time
from pathlib import Path

CHROME_STORE_URL = "https://chromewebstore.google.com/detail/synclingua-translator/mljjcbcijdfcddidpghgpmpofpikidca"

server_process = None
tray_icon = None
root = None
is_running = False
ui_queue = queue.Queue()
server_dir = None

def get_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        exe_dir = Path(sys.executable).resolve().parent
        if exe_dir.name.lower() == "launcher":
            return exe_dir.parent
        return exe_dir
    return Path(__file__).resolve().parent

def get_resource_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return Path(sys._MEIPASS)
    return get_base_dir()

BASE_DIR = get_base_dir()

def find_server_command():
    """Возвращает (cmd_list, server_dir)."""
    base = BASE_DIR

    # 1. Установленная структура Full / Lite
    for folder, exe_name in (
        ("SyncLingua-Server", "SyncLingua-Server.exe"),
        ("SyncLingua-Server-Lite", "SyncLingua-Server-Lite.exe"),
    ):
        d = base / folder
        exe = d / exe_name
        if exe.exists():
            return [str(exe)], d

    # 2. Скриптовый запуск внутри папки сервера
    for folder in ("SyncLingua-Server", "SyncLingua-Server-Lite"):
        d = base / folder
        py_file = d / "server.py"
        if py_file.exists():
            candidates = [
                d / "pythonw.exe",
                d / "python" / "pythonw.exe",
                d / "runtime" / "pythonw.exe",
                d / "venv" / "Scripts" / "pythonw.exe",
                d / ".venv" / "Scripts" / "pythonw.exe",
            ]
            py_exe = next((p for p in candidates if p.exists()), None)
            if not py_exe:
                py_exe = Path(shutil.which("pythonw") or shutil.which("python") or "pythonw.exe")
            return [str(py_exe), str(py_file)], d

    # 3. Dev-режим: server.py рядом с лаунчером
    dev_server = base / "server.py"
    if dev_server.exists():
        return [sys.executable, str(dev_server)], base

    # 4. Fallback: exe прямо в корне
    for exe_name in ("SyncLingua-Server.exe", "SyncLingua-Server-Lite.exe"):
        exe = base / exe_name
        if exe.exists():
            return [str(exe)], base

    raise FileNotFoundError("Не найден SyncLingua-Server(.exe) или server.py")

def get_voices_dir() -> Path:
    if server_dir:
        return server_dir / "voices"
    return BASE_DIR / "voices"

def run_server():
    global server_process, is_running, server_dir
    try:
        cmd, server_dir = find_server_command()
        log_path = BASE_DIR / "launcher_server.log"
        log_file = open(log_path, "a", encoding="utf-8", errors="ignore")

        server_process = subprocess.Popen(
            cmd,
            cwd=str(server_dir),
            stdout=log_file,
            stderr=subprocess.STDOUT,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        is_running = True

        # Ждём завершения процесса, не читая pipe вручную
        while server_process.poll() is None:
            time.sleep(1)
        is_running = False
        log_file.close()
    except Exception as e:
        is_running = False
        try:
            with open(BASE_DIR / "launcher_server.log", "a", encoding="utf-8") as f:
                f.write(f"\n[Launcher] Ошибка запуска сервера: {e}\n")
        except Exception:
            pass

def stop_server():
    global server_process, is_running
    if server_process:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(server_process.pid)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        else:
            server_process.terminate()
        server_process = None
    is_running = False

def post_ui(func):
    ui_queue.put(func)

def process_ui_queue():
    try:
        while True:
            func = ui_queue.get_nowait()
            func()
    except queue.Empty:
        pass
    if root:
        root.after(100, process_ui_queue)

def open_voices_folder():
    voices = get_voices_dir()
    voices.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        os.startfile(str(voices))
    else:
        subprocess.Popen(["xdg-open", str(voices)])

def show_instructions():
    def _dialog():
        msg = (
            "1. Установите расширение SyncLingua из Chrome Web Store.\n"
            "2. Откройте видео на YouTube/Twitch или запустите Zoom/Meet.\n"
            "3. Нажмите «Включить перевод» в расширении.\n\n"
            "Открыть Chrome Web Store сейчас?"
        )
        if messagebox.askyesno("Как установить расширение", msg):
            webbrowser.open(CHROME_STORE_URL)
    post_ui(_dialog)

def show_window(icon=None, item=None):
    def _show():
        if root:
            root.deiconify()
            root.lift()
            root.focus_force()
    post_ui(_show)

def hide_window():
    if root:
        root.withdraw()

def quit_app(icon=None, item=None):
    stop_server()
    if tray_icon:
        tray_icon.stop()
    if root:
        try:
            root.quit()
            root.destroy()
        except Exception:
            pass
    sys.exit(0)

def load_icon():
    for name in ("icon.ico", "icon.png"):
        for folder in (get_resource_dir(), BASE_DIR, BASE_DIR / "launcher"):
            p = folder / name
            if p.exists():
                try:
                    return Image.open(p)
                except Exception:
                    pass

    image = Image.new("RGB", (64, 64), color=(30, 144, 255))
    d = ImageDraw.Draw(image)
    d.line((40, 15, 25, 15), fill="white", width=5)
    d.line((25, 15, 25, 32), fill="white", width=5)
    d.line((25, 32, 40, 32), fill="white", width=5)
    d.line((40, 32, 40, 50), fill="white", width=5)
    d.line((40, 50, 25, 50), fill="white", width=5)
    return image

def setup_tray():
    global tray_icon
    menu = pystray.Menu(
        pystray.MenuItem("Открыть окно", show_window, default=True),
        pystray.MenuItem("Как установить расширение", lambda icon, item: show_instructions()),
        pystray.MenuItem("Открыть папку с голосами", lambda icon, item: open_voices_folder()),
        pystray.MenuItem("Свернуть в трей", lambda icon, item: hide_window()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Выход", quit_app),
    )
    tray_icon = pystray.Icon("SyncLingua", load_icon(), "SyncLingua", menu)
    threading.Thread(target=tray_icon.run, daemon=True).start()

def main():
    global root

    threading.Thread(target=run_server, daemon=True).start()
    setup_tray()

    root = tk.Tk()
    root.title("SyncLingua")
    root.geometry("320x170")
    root.resizable(False, False)
    root.eval("tk::PlaceWindow . center")
    root.protocol("WM_DELETE_WINDOW", hide_window)

    lbl_status = tk.Label(root, text="Сервер запускается...", fg="orange", font=("Arial", 12, "bold"))
    lbl_status.pack(pady=(25, 10))

    def update_status():
        if is_running:
            lbl_status.config(text="Сервер: ЗАПУЩЕН", fg="green")
        else:
            lbl_status.config(text="Сервер: остановлен", fg="red")
        root.after(1000, update_status)

    btn_hide = tk.Button(root, text="Свернуть в трей", command=hide_window, width=22)
    btn_hide.pack(pady=10)

    process_ui_queue()
    update_status()
    root.mainloop()

if __name__ == "__main__":
    main()