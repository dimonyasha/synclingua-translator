[Setup]
; Фиксированный GUID: нужен, чтобы обновления и удаление всегда находили эту же установку.
; НЕ МЕНЯЙТЕ его в будущих версиях.
AppId={{6F3B8C52-4D1E-4A7B-9C0E-5B2A7D91E3F4}
AppName=SyncLingua
AppVersion=1.9.0
AppPublisher=Dimonyasha
AppPublisherURL=https://github.com/dimonyasha/synclingua-translator
AppSupportURL=https://github.com/dimonyasha/synclingua-translator
AppUpdatesURL=https://github.com/dimonyasha/synclingua-translator
DefaultDirName={localappdata}\SyncLingua
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
DisableDirPage=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\SyncLingua-Server\SyncLingua-Server.exe
; Иконка установщика: файл icon.ico должен лежать рядом со скриптом, иначе компиляция упадёт.
SetupIconFile=icon.ico
OutputDir=Output
OutputBaseFilename=SyncLingua_Setup
Compression=lzma2/ultra64
SolidCompression=yes
; Словарь 256 МБ (значение в КБ). 1048576 КБ (1 ГБ) заставляло бы установщик занимать ~1 ГБ ОЗУ у пользователя.
LZMADictionarySize=262144
LZMANumFastBytes=273
LZMAUseSeparateProcess=yes
WizardStyle=modern
; Минимальная версия Windows
MinVersion=10.0

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
; Пути Source относительные: папки должны лежать рядом со скриптом.
Source: "SyncLingua-Server\*"; DestDir: "{app}\SyncLingua-Server"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "chrome-translator\*"; DestDir: "{app}\chrome-translator"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "SyncLingua-Setup-Assistant\*"; DestDir: "{app}\SyncLingua-Setup-Assistant"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "README.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "voices\*"; DestDir: "{app}\SyncLingua-Server\voices"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "bin\*"; DestDir: "{app}\SyncLingua-Server\bin"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\SyncLingua Server"; Filename: "{app}\SyncLingua-Server\SyncLingua-Server.exe"; WorkingDir: "{app}\SyncLingua-Server"
Name: "{autodesktop}\SyncLingua Server"; Filename: "{app}\SyncLingua-Server\SyncLingua-Server.exe"; WorkingDir: "{app}\SyncLingua-Server"; Tasks: desktopicon

[Run]
; После установки открываем README
Filename: "{app}\README.txt"; Description: "Открыть инструкцию (README.txt)"; Flags: postinstall shellexec
; Запускаем Setup Assistant
Filename: "{app}\SyncLingua-Setup-Assistant\SyncLingua-Setup-Assistant.exe"; Description: "Настроить программу (скачать модели и Ollama)"; Flags: postinstall nowait
