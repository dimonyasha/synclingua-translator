import PyInstaller.__main__
from PyInstaller.utils.hooks import collect_data_files

APP_NAME = "SyncLingua-Server"

# Собираем все файлы данных для tokenizers, включая метаданные
tokenizers_datas = collect_data_files('tokenizers')

PyInstaller.__main__.run([
    'server.py',
    '--name=%s' % APP_NAME,
    '--icon=icon.ico',
    '--onedir',
    '--noconfirm',
    '--clean',
    
    '--add-data=.venv_xtts/Lib/site-packages/piper/espeak-ng-data;piper/espeak-ng-data',
    '--add-data=certs;certs',
    
    '--collect-all=piper',
    '--collect-all=faster_whisper',
    
    # === XTTS и зависимости ===
    '--collect-all=TTS',
    '--collect-all=transformers',
    '--collect-data=transformers',
    '--collect-all=torch',
    '--collect-all=torchaudio',
    '--collect-all=truststore',
    '--collect-all=tokenizers',
    '--collect-all=torchcodec',
    '--copy-metadata=torchcodec',    
    
    # Копирование метаданных (оставляем для надежности)
    '--copy-metadata=transformers',
    '--copy-metadata=huggingface-hub',
    '--copy-metadata=tokenizers',
    '--copy-metadata=safetensors',
    '--copy-metadata=torch',
    '--copy-metadata=torchaudio',
    '--copy-metadata=regex',
    '--copy-metadata=requests',
    '--copy-metadata=tqdm',
    '--copy-metadata=filelock',
    '--copy-metadata=packaging',
    '--copy-metadata=torchcodec',    

    # Явные скрытые импорты для GPT-2
    '--hidden-import=transformers.models.gpt2',
    '--hidden-import=transformers.models.gpt2.modeling_gpt2',
    '--hidden-import=transformers.models.gpt2.configuration_gpt2',
    '--hidden-import=transformers.models.gpt2.tokenization_gpt2',
    '--hidden-import=certifi',
    '--hidden-import=torchcodec',
    '--collect-submodules=torchcodec',
    
    # Языковые модули TTS (нужны для инициализации XTTS)
    '--hidden-import=ko_speech_tools',
    '--hidden-import=ko_speech_tools.data',
    '--collect-all=ko_speech_tools',
    
    '--hidden-import=jamo',
    '--hidden-import=hangul_romanize',
    '--hidden-import=gruut',
    '--hidden-import=pypinyin',
    '--hidden-import=jieba',
    '--hidden-import=unidic',    
    '--hidden-import=torchcodec',
    '--hidden-import=torchcodec.decoders',
    
    # === Uvicorn и переводчики ===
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