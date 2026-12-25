import PyInstaller.__main__

APP_NAME = "SyncLingua-Server-Lite"

PyInstaller.__main__.run([
    'server.py',
    '--name=%s' % APP_NAME,
    '--icon=icon.ico',
    '--onedir',
    '--noconfirm',
    '--clean',
    
    # Добавляем папки с моделями Argos
    #'--add-data=argos_models;argos_models',
    
    # Явно копируем espeak-ng-data внутрь папки piper
    '--add-data=.venv_piper/Lib/site-packages/piper/espeak-ng-data;piper/espeak-ng-data',
    
    # Добавляем сертификаты Минцифры для GigaChat
    '--add-data=certs;certs',
    
    # Собираем все данные для Piper и Whisper (без torch и transformers)
    '--collect-all=piper',
    '--collect-all=faster_whisper',
    '--collect-all=truststore',
    
    # Скрытые импорты для Uvicorn (обязательно)
    '--hidden-import=uvicorn.logging',
    '--hidden-import=uvicorn.loops',
    '--hidden-import=uvicorn.loops.auto',
    '--hidden-import=uvicorn.protocols',
    '--hidden-import=uvicorn.protocols.http',
    '--hidden-import=uvicorn.protocols.http.auto',
    '--hidden-import=uvicorn.protocols.websockets',
    '--hidden-import=uvicorn.protocols.websockets.auto',
    '--hidden-import=uvicorn.lifespan',
    '--hidden-import=uvicorn.lifespan.on',
    '--hidden-import=argostranslate',
    '--hidden-import=ctranslate2',
    '--hidden-import=multipart',
    '--collect-all=multipart',    
])

print("Сборка Setup Assistant (Lite)...")
PyInstaller.__main__.run([
    'setup_assistant.py',
    '--name=SyncLingua-Setup-Assistant-Lite',
    '--icon=icon.ico',
    '--onedir',
    '--noconfirm',
    '--clean',
    '--hidden-import=ollama',
    '--collect-all=ollama',
])
print("Сборка Lite завершена! Ищите папки dist/SyncLingua-Server-Lite и dist/SyncLingua-Setup-Assistant-Lite")