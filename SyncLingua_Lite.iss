[Setup]
AppId={{8A2C9E41-7B3F-4E1A-B5D8-9C0F6E2A4D7B}
AppName=SyncLingua Lite
AppVersion=1.9.0
AppPublisher=Dimonyasha
AppPublisherURL=https://github.com/dimonyasha/synclingua-translator
AppSupportURL=https://github.com/dimonyasha/synclingua-translator
AppUpdatesURL=https://github.com/dimonyasha/synclingua-translator
DefaultDirName={localappdata}\SyncLingua Lite
PrivilegesRequired=lowest
DisableProgramGroupPage=yes
DisableDirPage=no
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayIcon={app}\launcher\SyncLingua-Launcher.exe
SetupIconFile=icon.ico
OutputDir=Output
OutputBaseFilename=SyncLingua_Setup_Lite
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
Source: "SyncLingua-Server-Lite\*"; DestDir: "{app}\SyncLingua-Server-Lite"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "chrome-translator\*"; DestDir: "{app}\chrome-translator"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "SyncLingua-Setup-Assistant-Lite\*"; DestDir: "{app}\SyncLingua-Setup-Assistant-Lite"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "README.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "voices\*"; DestDir: "{app}\SyncLingua-Server-Lite\voices"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "bin\*"; DestDir: "{app}\SyncLingua-Server-Lite\bin"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "SyncLingua-Launcher\*"; DestDir: "{app}\launcher"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "icon.ico"; DestDir: "{app}\launcher"; Flags: ignoreversion

[Icons]
Name: "{group}\SyncLingua Lite"; Filename: "{app}\launcher\SyncLingua-Launcher.exe"; IconFilename: "{app}\launcher\icon.ico"
Name: "{group}\Удалить SyncLingua Lite"; Filename: "{uninstallexe}"
Name: "{autodesktop}\SyncLingua Lite"; Filename: "{app}\launcher\SyncLingua-Launcher.exe"; IconFilename: "{app}\launcher\icon.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\README.txt"; Description: "Открыть инструкцию (README.txt)"; Flags: postinstall shellexec
Filename: "{app}\SyncLingua-Setup-Assistant-Lite\SyncLingua-Setup-Assistant-Lite.exe"; Description: "Настроить программу (скачать модели)"; Flags: postinstall nowait skipifsilent
Filename: "{app}\launcher\SyncLingua-Launcher.exe"; Description: "Запустить SyncLingua"; Flags: postinstall nowait skipifsilent unchecked