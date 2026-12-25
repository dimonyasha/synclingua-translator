[Setup]
AppId={{6F3B8C52-4D1E-4A7B-9C0E-5B2A7D91E3F4}
AppName=SyncLingua
AppVersion=2.0.0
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
UninstallDisplayIcon={app}\launcher\SyncLingua-Launcher.exe
SetupIconFile=icon.ico
OutputDir=Output
OutputBaseFilename=SyncLingua_Setup
Compression=lzma2/ultra64
SolidCompression=yes
LZMADictionarySize=262144
LZMANumFastBytes=273
LZMAUseSeparateProcess=yes
WizardStyle=modern
MinVersion=10.0

[Languages]
Name: "russian"; MessagesFile: "compiler:Languages\Russian.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "SyncLingua-Server\*"; DestDir: "{app}\SyncLingua-Server"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "chrome-translator\*"; DestDir: "{app}\chrome-translator"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "SyncLingua-Setup-Assistant\*"; DestDir: "{app}\SyncLingua-Setup-Assistant"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "README.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "voices\*"; DestDir: "{app}\SyncLingua-Server\voices"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "bin\*"; DestDir: "{app}\SyncLingua-Server\bin"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "SyncLingua-Launcher\*"; DestDir: "{app}\launcher"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "icon.ico"; DestDir: "{app}\launcher"; Flags: ignoreversion

[Icons]
Name: "{group}\SyncLingua"; Filename: "{app}\launcher\SyncLingua-Launcher.exe"; IconFilename: "{app}\launcher\icon.ico"
Name: "{group}\Удалить SyncLingua"; Filename: "{uninstallexe}"
Name: "{autodesktop}\SyncLingua"; Filename: "{app}\launcher\SyncLingua-Launcher.exe"; IconFilename: "{app}\launcher\icon.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\README.txt"; Description: "Открыть инструкцию (README.txt)"; Flags: postinstall shellexec
Filename: "{app}\SyncLingua-Setup-Assistant\SyncLingua-Setup-Assistant.exe"; Description: "Настроить программу (скачать модели и Ollama)"; Flags: postinstall nowait skipifsilent
Filename: "{app}\launcher\SyncLingua-Launcher.exe"; Description: "Запустить SyncLingua"; Flags: postinstall nowait skipifsilent unchecked