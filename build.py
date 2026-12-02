import PyInstaller.__main__

APP_NAME = "SyncLingua-Server"

PyInstaller.__main__.run([
    'server.py',
    '--name=%s' % APP_NAME,
    '--icon=icon.ico',
    '--onedir',
    '--noconfirm',
    '--clean',
    
    # Добавляем папки с моделями Argos
    #'--add-data=argos_models;argos_models',
    
    # Явно копируем espeak-ng-data внутрь папки piper (ОБНОВЛЕН ПУТЬ НА .venv_xtts)
    '--add-data=.venv_xtts/Lib/site-packages/piper/espeak-ng-data;piper/espeak-ng-data',
    
    # Добавляем сертификаты Минцифры для GigaChat
    '--add-data=certs;certs',
    
    # Собираем все данные для Piper и Whisper
    '--collect-all=piper',
    '--collect-all=faster_whisper',
    
    # === НОВОЕ ДЛЯ XTTS ===
    '--collect-all=TTS',
    '--collect-all=transformers',
    '--collect-all=torch',
    '--collect-all=torchaudio',
    '--collect-all=truststore',
    '--hidden-import=certifi',
    # ======================

    # Скрытые импорты для Uvicorn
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
])

print("Сборка Setup Assistant...")
PyInstaller.__main__.run([
    'setup_assistant.py',
    '--name=SyncLingua-Setup-Assistant',
    '--icon=icon.ico',
    '--onedir',
    '--noconfirm',
    '--clean',
    '--hidden-import=ollama',
    '--collect-all=ollama',
])
print("Сборка завершена! Ищите папки dist/SyncLingua-Server и dist/SyncLingua-Setup-Assistant")