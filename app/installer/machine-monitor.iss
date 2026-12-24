; Machine monitor per-user installer (Inno Setup 6, no admin). Compiled by build.ps1, which stages the files:
;   iscc /DAppVersion=<x.y.z> /DStage=<folder> installer\machine-monitor.iss
; Command line of the installer:
;   /TASKS="autostart"    also start with Windows (silent installs skip it otherwise)
; The uninstaller keeps the user's settings (%APPDATA%\machine-monitor) and the engine's log.
;
; Not code signed: Windows SmartScreen warns on first run.

#ifndef AppVersion
  #error Pass the version: build.ps1 does
#endif
#ifndef Stage
  #define Stage "output\stage"
#endif

#define AppName "Machine monitor"
#define AppExe "machine-monitor.exe"
; The name the app itself uses (app/crates/gui/src/desktop/mod.rs NAME): its mutex, shell window and Run entry.
#define InternalName "machine-monitor"
; Only an installer test changes these two, so that it never touches a real install or autostart entry.
#ifndef RunName
  #define RunName InternalName
#endif
#ifndef AppGuid
  #define AppGuid "8B0E4C1F-6D2A-4E57-9C3B-2A71F5D94E08"
#endif

[Setup]
; A new GUID would make an upgrade install beside the old version: never change it.
AppId={{{#AppGuid}}
AppName={#AppName}
AppVersion={#AppVersion}
AppPublisher={#AppName}
DefaultDirName={autopf}\{#AppName}
; {autopf} is %LOCALAPPDATA%\Programs without admin.
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
DisableProgramGroupPage=yes
DisableReadyPage=yes
WizardStyle=modern
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
OutputDir=output
OutputBaseFilename=machine-monitor-{#AppVersion}-windows-x64-setup
Compression=lzma2
SolidCompression=yes
; The app is asked to quit by the code below; nothing is force-killed.
CloseApplications=yes
CloseApplicationsFilter={#AppExe}
RestartApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
; Unchecked: starting with Windows is the user's choice.
Name: "autostart"; Description: "Start {#AppName} with Windows"; Flags: unchecked

[InstallDelete]
; A file the new engine no longer has must not stay behind.
Type: filesandordirs; Name: "{app}\engine"

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{autoprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"

[Registry]
; The same value the app's own switch writes (app/crates/platform/src/autostart.rs). The StartupApproved value is
; what Task Manager's Startup tab reads: 02 = enabled.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; \
  ValueName: "{#RunName}"; ValueData: """{app}\{#AppExe}"" --tray"; Tasks: autostart
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"; ValueType: binary; \
  ValueName: "{#RunName}"; ValueData: "02 00 00 00 00 00 00 00 00 00 00 00"; Tasks: autostart

[Run]
; Skipped under /SILENT and /VERYSILENT.
Filename: "{app}\{#AppExe}"; Description: "Launch {#AppName}"; Flags: nowait postinstall skipifsilent

[Code]
const
  // app/crates/platform/src/single_instance.rs: the app's per-session mutex.
  AppMutex = 'Local\{#InternalName}';
  // app/crates/platform/src/shell: the app's hidden window; its WM_ENDSESSION quits the app and its engine.
  ShellWindowClass = '{#InternalName}-shell';
  WM_ENDSESSION = $16;
  ENDSESSION_CLOSEAPP = 1;
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  StartupApprovedKey = 'Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run';

var
  RestartApp: Boolean; { the app ran when Setup closed it }

function AppRunning: Boolean;
begin
  Result := CheckForMutexes(AppMutex);
end;

{ Asks the app to quit the way Windows does at the end of a session. True when it is gone. }
function StopApp: Boolean;
var
  Wnd: HWND;
  I: Integer;
begin
  if AppRunning then
  begin
    Wnd := FindWindowByClassName(ShellWindowClass);
    if Wnd <> 0 then
      PostMessage(Wnd, WM_ENDSESSION, 1, ENDSESSION_CLOSEAPP);
    for I := 1 to 50 do
    begin
      if not AppRunning then
        Break;
      Sleep(200);
    end;
    if not AppRunning then
      Sleep(500); { the process ends after it lets go of the mutex }
  end;
  Result := not AppRunning;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  if AppRunning then
    RestartApp := True;
  if not StopApp then
    Result := '{#AppName} is still running. Choose Quit from its tray icon, then run Setup again.';
end;

{ True when the finish page's "Launch" box was ticked. Its entry has already run when ssDone comes. }
function LaunchOptionTicked: Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 0 to WizardForm.RunList.Items.Count - 1 do
    if WizardForm.RunList.Checked[I] then
      Result := True;
end;

{ Brings the app back into the tray after an upgrade. }
procedure CurStepChanged(CurStep: TSetupStep);
var
  ResultCode: Integer;
begin
  if (CurStep = ssDone) and RestartApp and not LaunchOptionTicked then
    if not ExecAsOriginalUser(ExpandConstant('{app}\{#AppExe}'), '--tray', '', SW_HIDE, ewNoWait, ResultCode) then
      Log('Starting the app again failed: ' + SysErrorMessage(ResultCode));
end;

{ Removes the Run entry only when it starts this install's exe. This also covers one the app's own switch wrote. }
procedure RemoveAutostart;
var
  Value, Mine: String;
begin
  Mine := Lowercase('"' + ExpandConstant('{app}\{#AppExe}') + '"');
  if RegQueryStringValue(HKCU, RunKey, '{#RunName}', Value) and (Pos(Mine, Lowercase(Value)) = 1) then
  begin
    RegDeleteValue(HKCU, RunKey, '{#RunName}');
    RegDeleteValue(HKCU, StartupApprovedKey, '{#RunName}');
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  case CurUninstallStep of
    usUninstall:
      // Before the exe is deleted. If the app will not quit, Inno reports the locked file.
      if not StopApp then
        Log('The app is still running after the quit request.');
    usPostUninstall:
      RemoveAutostart;
  end;
end;
