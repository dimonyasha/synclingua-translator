import subprocess
import threading
import webbrowser
import pystray
from PIL import Image, ImageDraw
import tkinter as tk
from tkinter import messagebox
import sys
import os
import time

# --- НАСТРОЙКИ ---
SERVER_URL = "http://127.0.0.1:8000"
CHROME_STORE_URL = "https://chrome.google.com/webstore/detail/synclingua" # Замени на реальную ссылку
VOICES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "voices")

server_process = None
tray_icon = None
root = None

# --- ЛОГИКА СЕРВЕРА ---
def run_server():
    global server_process
    server_process = subprocess.Popen(
        [sys.executable, "server.py"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
    )
    for line in server_process.stdout:
        print(f"[Server] {line.strip()}")

def stop_server():
    global server_process
    if server_process:
        if os.name == 'nt':
            subprocess.run(['taskkill', '/F', '/T', '/PID', str(server_process.pid)], 
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        else:
            server_process.terminate()
        server_process = None

# --- ЛОГИКА ТРЕЯ ---
def open_voices_folder():
    if not os.path.exists(VOICES_DIR):
        os.makedirs(VOICES_DIR)
    os.startfile(VOICES_DIR) if os.name == 'nt' else subprocess.Popen(['xdg-open', VOICES_DIR])

def show_instructions():
    msg = "1. Установите расширение из Chrome Web Store.\n2. Откройте видео на YouTube/Twitch.\n3. Нажмите 'Включить перевод' в расширении."
    messagebox.showinfo("Как установить расширение", msg)

def show_window(icon, item):
    if root:
        root.deiconify()
        root.lift()

def quit_app(icon, item):
    stop_server()
    if root:
        root.quit()
    icon.stop()
    sys.exit(0)

def create_image():
    # Временная иконка (синий квадрат)
    image = Image.new('RGB', (64, 64), color=(30, 144, 255))
    d = ImageDraw.Draw(image)
    # Рисуем простую букву S вручную линиями, чтобы не зависеть от шрифтов
    d.line((40, 15, 25, 15), fill="white", width=5)
    d.line((25, 15, 25, 32), fill="white", width=5)
    d.line((25, 32, 40, 32), fill="white", width=5)
    d.line((40, 32, 40, 50), fill="white", width=5)
    d.line((40, 50, 25, 50), fill="white", width=5)
    return image

def setup_tray():
    global tray_icon
    menu = pystray.Menu(
        pystray.MenuItem('Открыть окно', show_window, default=True),
        pystray.MenuItem('Как установить расширение', lambda: show_instructions()),
        pystray.MenuItem('Открыть папку с голосами', lambda: open_voices_folder()),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem('Выход', quit_app)
    )
    tray_icon = pystray.Icon("SyncLingua", create_image(), "SyncLingua Server", menu)
    # Запускаем трей в отдельном потоке, чтобы он не блокировал Tkinter
    threading.Thread(target=tray_icon.run, daemon=True).start()

# --- ЛОГИКА ГЛАВНОГО ОКНА (TKINTER) ---
def hide_window():
    root.withdraw() # Сворачивает окно в трей

def main():
    global root
    
    # 1. Запускаем сервер
    threading.Thread(target=run_server, daemon=True).start()
    
    # 2. Настраиваем трей
    setup_tray()
    
    # 3. Создаем простое окно
    root = tk.Tk()
    root.title("SyncLingua Launcher")
    root.geometry("300x150")
    root.resizable(False, False)
    
    # Центрируем окно
    root.eval('tk::PlaceWindow . center')
    
    # Перехватываем крестик (закрытие окна = сворачивание в трей)
    root.protocol("WM_DELETE_WINDOW", hide_window)

    # UI элементы
    lbl_status = tk.Label(root, text="Сервер: ЗАПУЩЕН", fg="green", font=("Arial", 12, "bold"))
    lbl_status.pack(pady=20)

    btn_hide = tk.Button(root, text="Свернуть в трей", command=hide_window, width=20)
    btn_hide.pack(pady=10)

    # Запускаем окно
    root.mainloop()

if __name__ == "__main__":
    main()