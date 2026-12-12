#ifdef FixtureId
  #define ProductName "DevStation Stage A " + FixtureId
  #define ProductId "DevStation.StageA." + FixtureId
  #define DefaultPath "{localappdata}\" + ProductId + "\Programs\DevStation"
  #define LaunchFile "fixture.cmd"
  #define AfterDesktop "; AfterInstall: PauseAfterDesktop"
  #define RunWait " waituntilterminated"
#else
  #ifdef InstallFixtureId
    #define ProductName "DevStation.StageD." + InstallFixtureId
    #define ProductId ProductName
    #define DefaultPath "{localappdata}\" + ProductName + "\Programs\DevStation"
  #else
    #define ProductName "DevStation (Development Preview)"
    #define ProductId "{{F38C34E1-67D9-471D-B659-4BBA88712C91}"
    #define DefaultPath "{localappdata}\Programs\DevStation"
  #endif
  #define LaunchFile "DevStation.exe"
  #define AfterDesktop ""
  #define RunWait " nowait"
#endif

[Setup]
AppId={#ProductId}
AppName={#ProductName}
AppVersion={#ProductVersion}
AppPublisher=DevStation
VersionInfoVersion={#WindowsFileVersion}
VersionInfoProductTextVersion={#ProductVersion}
VersionInfoDescription={#ProductName}
SetupIconFile=..\assets\devstation.ico
WizardStyle=modern
DisableWelcomePage=no
DefaultDirName={#DefaultPath}
DisableProgramGroupPage=yes
DisableDirPage=no
UsePreviousAppDir=no
UsePreviousTasks=no
PrivilegesRequired=lowest
SetupArchitecture=x64
ArchitecturesAllowed=x64os
ArchitecturesInstallIn64BitMode=x64os
MinVersion=10.0.26100
CloseApplications=no
RestartApplications=no
SetupMutex={#ProductId}
OutputBaseFilename={#OutputName}
SolidCompression=yes
Compression=lzma2/fast
Uninstallable=yes
CreateUninstallRegKey=no
#ifndef FixtureId
ExtraDiskSpaceRequired={#PayloadBytes}
UninstallFilesDir={app}\Maintenance
InfoBeforeFile={#NoticePath}
DirExistsWarning=no
#endif

[Tasks]
Name: "desktop"; Description: "Create a Desktop shortcut"
Name: "startmenu"; Description: "Create a Start Menu shortcut"

[Files]
#ifdef FixtureId
Source: "{#PayloadPath}"; DestDir: "{app}"; DestName: "fixture.cmd"; AfterInstall: VerifyFixturePayload
#else
Source: "{#SetupHelperPath}"; DestName: "DevStation.Setup.exe"; Flags: dontcopy
Source: "{#BridgePath}"; DestName: "DevStation.SetupBridge.dll"; Flags: dontcopy
Source: "{#PayloadPath}"; DestName: "DevStation-runtime.tar"; Flags: dontcopy solidbreak
Source: "{#SetupHelperPath}"; DestDir: "{app}\Maintenance"; Flags: ignoreversion
Source: "{#BridgePath}"; DestDir: "{app}\Maintenance"; Flags: ignoreversion
#endif

#ifdef FixtureId
[Icons]
Name: "{userdesktop}\{#ProductName}"; Filename: "{app}\{#LaunchFile}"; WorkingDir: "{app}"; Tasks: desktop; Check: MayPublish{#AfterDesktop}
Name: "{userprograms}\{#ProductName}"; Filename: "{app}\{#LaunchFile}"; WorkingDir: "{app}"; Tasks: startmenu; Check: MayPublish; AfterInstall: Log('Stage A: fixture Start Menu shortcut published')

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: string; ValueName: "DisplayName"; ValueData: "{#ProductName}"; Flags: uninsdeletekey; Check: MayPublish
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: string; ValueName: "DisplayVersion"; ValueData: "{#ProductVersion}"; Check: MayPublish
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: string; ValueName: "Publisher"; ValueData: "DevStation"; Check: MayPublish
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: string; ValueName: "InstallLocation"; ValueData: "{app}"; Check: MayPublish
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: string; ValueName: "UninstallString"; ValueData: """{uninstallexe}"""; Check: MayPublish
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: dword; ValueName: "NoModify"; ValueData: "1"; Check: MayPublish
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1"; ValueType: dword; ValueName: "NoRepair"; ValueData: "1"; Check: MayPublish; AfterInstall: Log('Stage A: fixture registration published')
#endif

[Run]
Filename: "{app}\{#LaunchFile}"; WorkingDir: "{app}"; Description: "Launch {#ProductName}"; Flags: postinstall unchecked skipifsilent shellexec{#RunWait}; Check: MayPublish

#ifdef FixtureId
[UninstallDelete]
Type: files; Name: "{app}\stage-a-launched.txt"
#endif

[Code]
const
  FileAttributeDirectory = $10;
  FileAttributeReparsePoint = $400;
  InvalidFileAttributes = $FFFFFFFF;
  FixtureRegistryKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{#ProductId}_is1';
var
  ReadyForPublication: Boolean;

function GetFileAttributes(Path: String): LongWord;
  external 'GetFileAttributesW@kernel32.dll stdcall';
function GetDriveType(Root: String): LongWord;
  external 'GetDriveTypeW@kernel32.dll stdcall';
function ScanCharacters(Value, Characters: String): UInt64;
  external 'StrPBrkW@shlwapi.dll stdcall';
function GetVolumeInformation(Root: String; VolumeName: LongWord; NameSize: LongWord;
  SerialNumber: LongWord; MaxComponentLength: LongWord; Flags: LongWord;
  FileSystem: String; FileSystemSize: LongWord): Boolean;
  external 'GetVolumeInformationW@kernel32.dll stdcall';
function GetProfileFolder(Window: LongWord; Folder: Integer; Token: LongWord;
  Flags: LongWord; Path: String): Integer;
  external 'SHGetFolderPathW@shell32.dll stdcall';
#ifdef FixtureId
function PostWizardMessage(Window: HWND; Message: LongWord; WParam, LParam: LongWord): Boolean;
  external 'PostMessageW@user32.dll stdcall';
#endif

function IsBelow(Path, Parent: String): Boolean;
begin
  Result := Pos(Lowercase(AddBackslash(Parent)), Lowercase(Path)) = 1;
end;

function SafeComponent(Part: String): Boolean;
var
  Dot: Integer;
  Base, Last: String;
begin
  Result := False;
  if (Length(Part) = 0) or (Length(Part) > 255) then Exit;
  Last := Copy(Part, Length(Part), 1);
  if (Last = '.') or (Last = ' ') then Exit;
  { Use the wide Windows comparison at the filesystem boundary. Pascal
    Script's mixed-string Pos can translate Unicode names into ANSI '?'. }
  if ScanCharacters(Part, '<>:"/|?*' +
    (#1#2#3#4#5#6#7#8#9#10#11#12#13#14#15#16#17#18#19#20#21#22#23#24#25#26#27#28#29#30#31)) <> 0 then Exit;
  Dot := Pos('.', Part);
  if Dot > 0 then Part := Copy(Part, 1, Dot - 1);
  Base := Lowercase(Trim(Part));
  if (Base = 'con') or (Base = 'prn') or (Base = 'aux') or (Base = 'nul') or
     (Base = 'conin$') or (Base = 'conout$') then Exit;
  if (Length(Base) = 4) and
     ((Copy(Base, 1, 3) = 'com') or (Copy(Base, 1, 3) = 'lpt')) and
     (Pos(Copy(Base, 4, 1), '123456789' + #185 + #178 + #179) > 0) then Exit;
  Result := True;
end;

function SafeDirectoryChain(Path: String): Boolean;
var
  Current, Part, Character: String;
  I, AttributeError: Integer;
  Attributes: LongWord;
begin
  Result := False;
  if Length(Path) < 4 then Exit;
  if (Pos(Uppercase(Path[1]), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') = 0) or
     (Copy(Path, 2, 2) <> ':\') then Exit;
  Current := Copy(Path, 1, 3);
  if GetDriveType(Current) <> 3 then Exit;
  Part := '';
  for I := 4 to Length(Path) do begin
    Character := Copy(Path, I, 1);
    if Character <> '\' then Part := Part + Character;
    if (Character = '\') or (I = Length(Path)) then begin
      if not SafeComponent(Part) then begin
        Log('Stage A: invalid path component.');
        Exit;
      end;
      Current := AddBackslash(Current) + Part;
      Part := '';
      Attributes := GetFileAttributes(Current);
      AttributeError := DLLGetLastError;
      if Attributes <> InvalidFileAttributes then begin
        if ((Attributes and FileAttributeDirectory) = 0) or
           ((Attributes and FileAttributeReparsePoint) <> 0) then begin
          Log('Stage A: existing path component is a file or reparse point.');
          Exit;
        end;
      end else if (AttributeError <> 2) and (AttributeError <> 3) then begin
        Log('Stage A: cannot inspect path component, Win32 error ' + IntToStr(AttributeError) + '.');
        Exit;
      end;
    end;
  end;
  Result := True;
end;

function AllowedLocation(Path: String): Boolean;
var
  Profile, FileSystem, StatePath: String;
begin
  Result := False;
  if Length(Path) + {#LongestPayloadPath} + 1 >= 260 then begin
    Log('Stage A: path exceeds the runtime path budget.');
    Exit;
  end;
#ifndef FixtureId
  if Length(ExtractFileDir(Path)) + 17 + {#LongestPayloadPath} + 1 >= 260 then Exit;
#endif
  if not SafeDirectoryChain(Path) then Exit;
  SetLength(FileSystem, 32);
  if not GetVolumeInformation(Copy(Path, 1, 3), 0, 0, 0, 0, 0, FileSystem, 32) then Exit;
  if Uppercase(Copy(FileSystem, 1, Pos(#0, FileSystem) - 1)) <> 'NTFS' then Exit;
#ifdef FixtureId
  Result := IsBelow(Path, ExpandConstant('{localappdata}\{#ProductId}'));
#else
#ifdef InstallFixtureId
  Result := IsBelow(Path, ExpandConstant('{localappdata}\{#ProductId}\Programs'));
#else
  SetLength(Profile, 260);
  if GetProfileFolder(0, $28, 0, 0, Profile) <> 0 then Exit;
  SetLength(Profile, Pos(#0, Profile) - 1);
  StatePath := ExpandConstant('{localappdata}\DevStation');
  if Pos(Lowercase(ExpandConstant('{localappdata}\DevStation.StageD.')), Lowercase(Path)) = 1 then Exit;
  Result := IsBelow(Path, Profile) and (CompareText(Path, StatePath) <> 0) and
    not IsBelow(Path, StatePath) and not IsBelow(StatePath, Path);
#endif
#endif
end;

function EmptyDirectory(Path: String): Boolean;
var
  Item: TFindRec;
begin
  Result := not DirExists(Path);
  if Result then Exit;
  if not FindFirst(AddBackslash(Path) + '*', Item) then Exit;
  try
    repeat
      if (Item.Name <> '.') and (Item.Name <> '..') then Exit;
    until not FindNext(Item);
    Result := True;
  finally
    FindClose(Item);
  end;
end;

#ifndef FixtureId
  #include "InstallationWizard.iss"
#else
function NextButtonClick(PageID: Integer): Boolean;
begin
  Result := True;
  if PageID <> wpSelectDir then Exit;
  Result := AllowedLocation(WizardDirValue);
  if not Result then SuppressibleMsgBox(
    'Choose a dedicated local NTFS folder within the current Windows profile.', mbError, MB_OK, IDOK);
end;

procedure InitializeWizard;
begin
#ifdef FixtureId
  if ExpandConstant('{param:FOUNDATIONCANCEL}') = '1' then
    if not PostWizardMessage(WizardForm.Handle, $0010, 0, 0) then
      RaiseException('Could not request cancellation of the disposable wizard.');
#else
  WizardForm.WelcomeLabel2.Caption :=
    'Development preview. This build contains the verified runtime for inspection. ' +
    'Database provisioning and protected configuration are required before DevStation can be installed or launched.';
#endif
end;

function InitializeSetup: Boolean;
begin
  Result := not IsAdmin;
#ifndef FixtureId
  if Result and (ExpandConstant('{param:FOUNDATIONVERIFY}') = '1') then begin
    ExtractTemporaryFile('DevStation-runtime.tar');
    if CompareText(GetSHA256OfFile(ExpandConstant('{tmp}\DevStation-runtime.tar')), '{#PayloadSha256}') <> 0 then
      RaiseException('Embedded runtime archive integrity mismatch.');
    Log('Stage A: embedded runtime archive verified: {#PayloadSha256}');
    Result := False;
  end;
#endif
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  if not AllowedLocation(WizardDirValue) or not EmptyDirectory(WizardDirValue) then begin
    Result := 'Choose a dedicated, empty installation folder.';
    Exit;
  end;
#ifdef FixtureId
  Result := '';
  if RegKeyExists(HKCU, FixtureRegistryKey) or RegKeyExists(HKLM, FixtureRegistryKey) or
     FileExists(ExpandConstant('{userdesktop}\{#ProductName}.lnk')) or
     FileExists(ExpandConstant('{userprograms}\{#ProductName}.lnk')) then
    Result := 'The disposable fixture identity is already in use.'
  else if ExpandConstant('{param:FOUNDATIONCANCEL}') = '1' then
    Result := 'The disposable cancellation event did not run.';
#else
  Result := 'This development preview cannot install DevStation. Database provisioning and protected configuration are pending.';
  Log('Stage A: development preview blocked before installation');
#endif
end;

function MayPublish: Boolean;
begin
#ifdef FixtureId
  Result := ReadyForPublication;
#else
  Result := False;
#endif
end;

#ifdef FixtureId
procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if ExpandConstant('{param:FOUNDATIONCANCEL}') = '1' then begin
    Cancel := True;
    Confirm := False;
    Log('Stage A: wizard cancelled before installation');
  end;
end;

procedure CurPageChanged(PageID: Integer);
var
  Mode: String;
begin
  Mode := ExpandConstant('{param:FOUNDATIONFINISH}');
  if (Mode <> 'launch') and (Mode <> 'skip') then Exit;
  if PageID = wpFinished then begin
    if (WizardForm.RunList.Items.Count <> 1) or WizardForm.RunList.Checked[0] then
      RaiseException('The disposable optional launch checkbox is not unchecked.');
    WizardForm.RunList.Checked[0] := Mode = 'launch';
    Log('Stage A: fixture completion choice: ' + Mode);
  end else if (PageID <> wpWelcome) and (PageID <> wpSelectDir) and
    (PageID <> wpSelectTasks) and (PageID <> wpReady) then Exit;
  if not PostWizardMessage(WizardForm.NextButton.Handle, $00F5, 0, 0) then
    RaiseException('Could not progress the disposable wizard.');
end;

procedure VerifyFixturePayload;
begin
  if ExpandConstant('{param:FOUNDATIONINTERRUPT}') = '1' then begin
    Log('Stage A: payload copied, publication pending');
    Sleep(30000);
    RaiseException('Disposable interruption checkpoint expired.');
  end;
  if not AllowedLocation(ExpandConstant('{app}')) or
     (CompareText(GetSHA256OfFile(ExpandConstant('{app}\fixture.cmd')), '{#PayloadSha256}') <> 0) then
    RaiseException('Disposable payload verification failed.');
  ReadyForPublication := True;
  Log('Stage A: fixture readiness verified');
end;

procedure PauseAfterDesktop;
begin
  Log('Stage A: fixture Desktop shortcut published');
  if ExpandConstant('{param:FOUNDATIONINTERRUPT}') = 'desktop' then begin
    Log('Stage A: first shortcut published, registration pending');
    Sleep(30000);
    RaiseException('Disposable publication checkpoint expired.');
  end;
end;

function InitializeUninstall: Boolean;
begin
  Result := not IsAdmin and AllowedLocation(ExpandConstant('{app}'));
end;
#endif
#endif
