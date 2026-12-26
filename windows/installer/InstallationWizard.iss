const
  MaxUninstallAttempts = 2;

var
  WorkPage: TOutputProgressWizardPage;
  PreparationPage: TOutputMarqueeProgressWizardPage;
  PreviewInput: String;
  PreviewDestination: String;
  PreviewAccepted, ToolsReady: Boolean;
  PreviewChecking, PreviewCancelled, PackagePageVisible, PreparationPageVisible: Boolean;
  PackageCallback: NativeInt;
  PreviewCancelButton: TNewButton;
  MaintenanceMode, MaintenanceAction, MaintenanceCommand, MaintenanceConfirmation: String;
  MaintenanceCanRollback, NeedsLegacyMigration: Boolean;
  MaintenancePage: TInputOptionWizardPage;
  BackupPage: TInputQueryWizardPage;
  UpgradeDatabasePage: TInputQueryWizardPage;
  UninstallIndex, BackupIndex: Integer;

#ifdef InstallFixtureId
  #include "InstallationFixture.iss"
#endif

function ExchangeSetup(Helper, Request, Response: String; Capacity: LongWord;
  Progress: NativeInt; Cancellable: LongWord): LongWord;
  external 'ExchangeDevStationSetup@{tmp}\DevStation.SetupBridge.dll stdcall delayload';

function JsonQuote(Value: String): String;
var
  I, C: Integer;
  Ch: String;
  Hex: String;
begin
  Result := '"';
  Hex := '0123456789abcdef';
  for I := 1 to Length(Value) do begin
    Ch := Copy(Value, I, 1);
    C := Ord(Value[I]);
    if (Ch = '"') or (Ch = '\') then Result := Result + '\' + Ch
    else if C < 32 then
      Result := Result + '\u00' + Copy(Hex, C div 16 + 1, 1) + Copy(Hex, C mod 16 + 1, 1)
    else Result := Result + Ch;
  end;
  Result := Result + '"';
end;

function JsonValue(Response, Key: String): String;
var
  Start, Ending: Integer;
begin
  Result := '';
  Key := '"' + Key + '":';
  Start := Pos(Key, Response);
  if Start = 0 then Exit;
  Response := Copy(Response, Start + Length(Key), Length(Response));
  if Copy(Response, 1, 1) = '"' then begin
    Response := Copy(Response, 2, Length(Response));
    Ending := Pos('"', Response);
  end else if Copy(Response, 1, 1) = '[' then
    Ending := Pos(']', Response) + 1
  else begin
    Ending := Pos(',', Response);
    if (Ending = 0) or ((Pos('}', Response) > 0) and (Pos('}', Response) < Ending)) then
      Ending := Pos('}', Response);
  end;
  if Ending > 0 then Result := Copy(Response, 1, Ending - 1);
end;

function BoolJson(Value: Boolean): String;
begin
  if Value then Result := 'true' else Result := 'false';
end;

function PackageProgress(Phase, Percent: LongWord): LongWord;
var
  Status: String;
begin
  Result := 0;
  if PreviewChecking and PreviewCancelled then Result := 1;
  if Phase = 0 then Exit;
  case Phase of
    1: Status := 'Checking the installation package';
    2: Status := 'Unpacking installation files';
    3: Status := 'Verifying installation files';
    4: Status := 'Preparing Local Station settings';
    5: Status := 'Checking that Local Station is ready to start';
    6: Status := 'Cleaning up installation files';
  end;
  if (Percent = 0) or (Percent = 100) then
    Log('Setup package phase ' + IntToStr(Phase) + ', progress ' + IntToStr(Percent) + '%.');
  if PreviewChecking and not PreviewCancelled then PreviewCancelButton.Enabled := True;
#ifdef InstallFixtureId
  if FixtureAuto and FixtureCancelPreview and PreviewChecking and (Phase = 3) and (Percent = 0) then
    FixturePost(PreviewCancelButton.Handle, $00F5, 0, 0);
#endif
  if PreparationPageVisible then begin
    PreparationPage.SetText(Status, 'This may take several minutes.');
    Exit;
  end;
  if not PackagePageVisible then Exit;
  WorkPage.SetText(Status, '');
  if (Phase = 1) or (Phase = 3) then WorkPage.SetProgress(Percent, 100)
  else WorkPage.SetProgress(0, 0);
end;

function Exchange(Request: String): String;
var
  Buffer, Operation: String;
  Status, Cancellable: LongWord;
  Progress: NativeInt;
begin
  if not ToolsReady then begin
    ExtractTemporaryFile('DevStation.Setup.exe');
    ExtractTemporaryFile('DevStation.SetupBridge.dll');
    if (CompareText(GetSHA256OfFile(ExpandConstant('{tmp}\DevStation.SetupBridge.dll')), '{#BridgeSha256}') <> 0) or
       (CompareText(GetSHA256OfFile(ExpandConstant('{tmp}\DevStation.Setup.exe')), '{#SetupHelperSha256}') <> 0) then
      RaiseException('Setup component integrity verification failed.');
    ToolsReady := True;
  end;
#ifdef InstallFixtureId
  Request := Copy(Request, 1, Length(Request) - 1) + ',"fixture":"{#InstallFixtureId}"}';
#endif
  SetLength(Buffer, 32768);
  Operation := JsonValue(Request, 'operation');
  Progress := 0;
  Cancellable := 0;
  if (Operation = 'install-preview') or (Operation = 'install-legacy-preview') or
    (Operation = 'install-configure') or (Operation = 'install-legacy-configure') or
    (Operation = 'install-publish') or (Operation = 'install-abandon') or
    (Operation = 'maint-replace') or (Operation = 'maint-publish') or (Operation = 'maint-detect') then begin
    if PackageCallback = 0 then PackageCallback := CreateCallback(@PackageProgress);
    Progress := PackageCallback;
  end;
  if PreviewChecking and (Operation = 'install-preview') then Cancellable := 1;
  Log('Setup helper starting ' + Operation + '.');
  Status := ExchangeSetup(ExpandConstant('{tmp}\DevStation.Setup.exe'), Request, Buffer, 32768, Progress, Cancellable);
  if Status <> 0 then begin
    Log('Setup helper communication failed with Windows error ' + IntToStr(Status) + '.');
    if Status = 1460 then Result := '{"ok":false,"code":"SETUP_TIMEOUT"}'
    else if Status = 1223 then Result := '{"ok":false,"code":"SETUP_CANCELLED"}'
    else Result := '{"ok":false,"code":"SETUP_BRIDGE_FAILED"}';
  end
  else Result := Copy(Buffer, 1, Pos(#0, Buffer) - 1);
#ifdef InstallFixtureId
  if JsonValue(Result, 'code') = 'RUNTIME_PLACEMENT_FAILED' then
    Log('Setup runtime placement Windows error ' + IntToStr(StrToIntDef(JsonValue(Result, 'errorNumber'), -1)) + '.');
#endif
  Request := '';
end;

function ErrorMessage(Response: String): String;
var
  Code: String;
begin
  Code := JsonValue(Response, 'code');
  if Code = 'CHROME_UNAVAILABLE' then
    Result := 'Install a supported, Google-signed copy of Chrome for Windows, then try again.'
  else if Code = 'CHROME_PROFILE_POLICY' then
    Result := 'Chrome policy redirects its profile. Ask your Windows administrator to allow a dedicated app profile.'
  else if (Code = 'EXISTING_INSTALLATION') or (Code = 'INSTALLATION_RECOVERY_REQUIRED') or
    (Code = 'CONFIGURATION_CONFLICT') or (Code = 'JOURNAL_BINDING_MISMATCH') then
    Result := 'Setup found existing or interrupted installation state. Use the original build and folder to resume, or contact your Local Station administrator for maintenance.'
  else if (Code = 'OWNERSHIP_UNCERTAIN') or (Code = 'STALE_OWNERSHIP') or (Code = 'PROBE_CLEANUP') then
    Result := 'Setup cannot verify that the Local Station processes stopped. Contact your Local Station administrator before making further changes.'
  else if Code = 'WORKLOAD_CHANGED' then
    Result := 'The previous shutdown confirmation is no longer valid. Reopen maintenance to review current services and terminals.'
  else if Code = 'MAINTENANCE_UNAVAILABLE' then
    Result := 'Local Station is starting or shutting down. Wait for it to finish, then try maintenance again.'
  else if Code = 'SHUTDOWN_IN_DEVSTATION' then
    Result := 'Use Local Station to review and confirm shutdown, then reopen Setup.'
  else if Code = 'SHUTDOWN_NOT_CLEAN' then
    Result := 'Local Station did not close cleanly. Setup left your installation in place. Check the Local Station log before trying again.'
  else if Code = 'DOWNGRADE_UNSUPPORTED' then
    Result := 'This installer is older than the installed version. Use the installed version or a newer compatible installer.'
  else if (Code = 'SQLITE_INCOMPATIBLE_RUNTIME') or (Code = 'VERIFIED_BACKUP_REQUIRED') then
    Result := 'Setup could not verify that the saved runtime supports the active SQLite schema. Use the current installer to resume maintenance.'
  else if Code = 'SQLITE_RECOVERY_REQUIRED' then
    Result := 'Setup could not verify protected SQLite storage. Keep the installation files and use a verified backup to recover.'
  else if Code = 'SQLITE_EXTERNAL_WRITERS' then
    Result := 'The legacy database still has active sessions or prepared transactions. Ask your database administrator to quiesce the registered database and retry.'
  else if Code = 'SQLITE_SOURCE_RETIRED_WITHOUT_STAGE' then
    Result := 'The legacy database is closed and Setup could not verify a staged SQLite copy. Ask your database administrator to recover the registered source before retrying.'
  else if (Code = 'SQLITE_LEGACY_KEY_MISMATCH') or (Code = 'BACKUP_BINDING_MISMATCH') then
    Result := 'Setup could not match the recovery backup or encryption key to this installation.'
  else if Code = 'BACKUP_PASSPHRASE_REQUIRED' then
    Result := 'Use a recovery passphrase of at least 16 characters.'
  else if Code = 'SHORTCUT_CONFLICT' then
    Result := 'A shortcut with this name already exists. Preserve it and unselect the shortcut in Setup, or ask your Local Station administrator to review the conflict.'
  else if (Code = 'SHORTCUT_PUBLICATION_FAILED') or (Code = 'REGISTRATION_FAILED') then
    Result := 'Windows could not publish the installation entry or shortcut. Use this build and installation folder to resume, or ask your Local Station administrator to review the recovery journal.'
  else if (Code = 'PACKAGE_INTEGRITY') or (Code = 'PACKAGE_EXTRACTION') then
    Result := 'Setup could not verify or unpack the installation files. Check available disk space and obtain a verified installer.'
  else if Code = 'SETUP_TIMEOUT' then
    Result := 'Setup ran out of time. Close other apps that are using the disk, then retry with the same installer and installation folder. If it happens again, keep the Setup log for support.'
  else if Code = 'SETUP_BRIDGE_FAILED' then
    Result := 'Setup could not communicate with its helper. Retry with the same installer. If it happens again, keep the Setup log for support.'
  else
    Result := 'Check that your Windows account can write to the installation folder. If Setup was interrupted, run the same installer again.';
  if Code <> '' then Result := Result + #13#10 + 'Setup status ' + Code + '.';
end;

function BaseRequest(Operation: String): String;
begin
  Result := '{"operation":' + JsonQuote(Operation) + ',"destination":' + JsonQuote(WizardDirValue) +
    ',"manifestSha256":"{#ManifestSha256}"';
end;

function JsonString(Response, Key: String): String;
var
  I, Start, Digit: Integer;
  Ch: String;
begin
  Result := '';
  Key := '"' + Key + '":"';
  Start := Pos(Key, Response);
  if Start = 0 then Exit;
  I := Start + Length(Key);
  while I <= Length(Response) do begin
    Ch := Copy(Response, I, 1);
    if Ch = '"' then Exit;
    if Ch = '\' then begin
      I := I + 1;
      Ch := Copy(Response, I, 1);
      if Ch = 'u' then begin
        Digit := StrToIntDef('$' + Copy(Response, I + 1, 4), -1);
        if Digit < 0 then RaiseException('Invalid setup response.');
        Ch := Chr(Digit);
        I := I + 4;
      end else if (Ch <> '\') and (Ch <> '"') then RaiseException('Invalid setup response.');
    end;
    Result := Result + Ch;
    I := I + 1;
  end;
  RaiseException('Invalid setup response.');
end;

function AuthorizeMaintenance(Destination, Action, Notice: String): Boolean;
var
  Reply, Summary: String;
begin
  Result := False;
  MaintenanceConfirmation := '';
  Reply := Exchange('{"operation":"maint-preview","destination":' + JsonQuote(Destination) + '}');
  if JsonValue(Reply, 'ok') <> 'true' then begin
    MsgBox(ErrorMessage(Reply), mbError, MB_OK);
    Exit;
  end;
  Summary := 'Authorize Local Station to ' + Action + '?' + #13#10#13#10 +
    'Active services ' + JsonValue(Reply, 'services') + #13#10 +
    'Preparing services ' + JsonValue(Reply, 'preparing') + #13#10 +
    'Terminals ' + JsonValue(Reply, 'terminals') + #13#10#13#10 +
    'Continuing will stop these services and close these terminals. Your settings, saved data, and project files will be kept.';
  if Notice <> '' then Summary := Notice + #13#10#13#10 + Summary;
#ifdef InstallFixtureId
  if FixtureAuto and (ExpandConstant('{param:FIXTUREMAINT}') = '1') then
    Result := not FixtureCancel
  else
#endif
  Result := MsgBox(Summary, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  if Result then MaintenanceConfirmation := JsonValue(Reply, 'confirmation');
end;

function ArchiveInput: String;
begin
  Result := ',"archive":' + JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) +
    ',"archiveSha256":"{#PayloadSha256}"';
end;

procedure InvalidatePreview;
begin
  PreviewInput := '';
  PreviewAccepted := False;
end;

function AbandonPreview: String;
begin
  Result := Exchange('{"operation":"install-abandon","destination":' + JsonQuote(PreviewDestination) +
    ',"manifestSha256":"{#ManifestSha256}","archiveSha256":"{#PayloadSha256}","archive":' +
    JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) + '}');
  if JsonValue(Result, 'ok') = 'true' then PreviewDestination := '';
end;

procedure CancelPackageCheck(Sender: TObject);
begin
  if PreviewChecking and PreviewCancelButton.Enabled then begin
    PreviewCancelled := True;
    PreviewCancelButton.Enabled := False;
  end;
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if PreviewChecking then begin
    CancelPackageCheck(nil);
    Cancel := False;
    Confirm := False;
    Exit;
  end;
#ifdef InstallFixtureId
  if FixtureAuto then begin
    Cancel := True;
    Confirm := False;
  end;
#endif
end;

function RunPreview: Boolean;
var
  Input, Reply: String;
begin
  Result := False;
  InvalidatePreview;
  Input := ArchiveInput;
  WorkPage.Show;
  PackagePageVisible := True;
  try
    WorkPage.SetText('Preparing the installation package', 'This may take a moment.');
    WorkPage.SetProgress(0, 0);
    if not FileExists(ExpandConstant('{tmp}\DevStation-runtime.tar')) then
      ExtractTemporaryFile('DevStation-runtime.tar');
    PreviewDestination := WizardDirValue;
    PreviewChecking := True;
    PreviewCancelled := False;
    PreviewCancelButton.Enabled := False;
    PreviewCancelButton.Visible := True;
    try
      Reply := Exchange(BaseRequest('install-preview') + Input + '}');
    finally
      PreviewChecking := False;
      PreviewCancelButton.Visible := False;
    end;
    if JsonValue(Reply, 'code') = 'SETUP_CANCELLED' then begin
      Reply := AbandonPreview;
      if JsonValue(Reply, 'ok') = 'true' then begin
        Log('Setup package verification cancelled and staged files removed.');
#ifdef InstallFixtureId
        if FixtureAuto and FixtureCancelPreview then FixtureExit;
#endif
        Exit;
      end;
    end;
  finally
    PackagePageVisible := False;
    WorkPage.Hide;
  end;
  if JsonValue(Reply, 'ok') <> 'true' then begin
#ifdef InstallFixtureId
    if FixtureAuto then begin
      Log('Stage D: disposable preview declined ' + JsonValue(Reply, 'code'));
      FixtureExit;
      Exit;
    end;
#endif
    MsgBox(ErrorMessage(Reply), mbError, MB_OK);
    Exit;
  end;
  Result := True;
  PreviewInput := Input;
end;

function InitializeSetup: Boolean;
begin
  Result := not IsAdmin;
  if not Result then Exit;
  if ExpandConstant('{param:FOUNDATIONVERIFY}') = '1' then begin
    ExtractTemporaryFile('DevStation-runtime.tar');
    if CompareText(GetSHA256OfFile(ExpandConstant('{tmp}\DevStation-runtime.tar')), '{#PayloadSha256}') <> 0 then
      RaiseException('Embedded runtime archive integrity mismatch.');
    Log('Stage A: embedded runtime archive verified: {#PayloadSha256}');
    Result := False;
  end else if WizardSilent then
    Result := False;
end;

procedure InitializeWizard;
begin
  WizardForm.WelcomeLabel2.Caption :=
    'Setup will install the unsigned Local Station application for your Windows account. ' +
    'Local Station requires Google Chrome.';
  MaintenancePage := CreateInputOptionPage(wpInfoBefore, 'Maintain Local Station', 'Choose a maintenance operation',
    'Your settings and saved data will be kept.', True, False);
  BackupPage := CreateInputQueryPage(MaintenancePage.ID, 'Back up the environment key', 'Choose a recovery passphrase',
    'The backup contains the encrypted key. Store the backup and passphrase separately.');
  BackupPage.Add('Recovery passphrase', True);
  BackupPage.Add('Confirm recovery passphrase', True);
  UpgradeDatabasePage := CreateInputQueryPage(BackupPage.ID, 'Move data from an older version',
    'Sign in to the existing Local Station database',
    'Ask your database administrator to stop other connections before continuing. After the move, the previous version can no longer use this database.');
  UpgradeDatabasePage.Add('PostgreSQL username', False);
  UpgradeDatabasePage.Add('PostgreSQL password', True);
  WorkPage := CreateOutputProgressPage('Local Station setup', 'Please wait');
  PreparationPage := CreateOutputMarqueeProgressPage('Preparing Local Station', 'Please wait');
  PreviewCancelButton := TNewButton.Create(WizardForm);
  PreviewCancelButton.Parent := WorkPage.Surface;
  PreviewCancelButton.Caption := 'Cancel';
  PreviewCancelButton.SetBounds(WorkPage.SurfaceWidth - WizardForm.CancelButton.Width,
    WorkPage.SurfaceHeight - WizardForm.CancelButton.Height,
    WizardForm.CancelButton.Width, WizardForm.CancelButton.Height);
  PreviewCancelButton.OnClick := @CancelPackageCheck;
  PreviewCancelButton.Visible := False;
#ifdef InstallFixtureId
  FixtureReadInput;
#endif
end;

#ifndef InstallFixtureId
procedure CurPageChanged(PageID: Integer);
begin
  case PageID of
    wpWelcome: Log('DevStation wizard: welcome');
    wpInfoBefore: Log('DevStation wizard: notices');
    wpSelectDir: Log('DevStation wizard: location');
    wpSelectTasks: Log('DevStation wizard: shortcuts');
    wpReady: Log('DevStation wizard: ready');
  end;
end;
#endif

function ShouldSkipPage(PageID: Integer): Boolean;
begin
#ifdef InstallFixtureId
  if FixtureFinish(PageID) then begin
    Result := True;
    Exit;
  end;
#endif
  if PageID = MaintenancePage.ID then Result := MaintenanceMode = ''
  else if PageID = BackupPage.ID then Result := MaintenanceAction <> 'backup'
  else if PageID = UpgradeDatabasePage.ID then Result := not NeedsLegacyMigration or
    ((MaintenanceAction <> 'upgrade') and (MaintenanceAction <> 'recover') and
     (MaintenanceAction <> 'reinstall') and (MaintenanceAction <> 'repair'))
  else Result := (MaintenanceMode <> '') and ((PageID = wpSelectDir) or (PageID = wpSelectTasks));
end;

function NextButtonClick(PageID: Integer): Boolean;
var
  Reply, Detected, Location: String;
  Code: Integer;
begin
  Result := True;
  if PageID = wpWelcome then begin
    MaintenanceMode := '';
    NeedsLegacyMigration := False;
    MaintenanceAction := '';
#ifdef InstallFixtureId
    if not FixtureAuto or (ExpandConstant('{param:FIXTUREMAINT}') = '1') then begin
#endif
    Reply := Exchange('{"operation":"maint-detect","version":"{#ProductVersion}"}');
    if JsonValue(Reply, 'ok') <> 'true' then begin
      MsgBox(ErrorMessage(Reply), mbError, MB_OK);
      Result := False;
      Exit;
    end;
    Detected := JsonValue(Reply, 'state');
    if Detected = 'downgrade' then begin
#ifdef InstallFixtureId
      if FixtureAuto then begin
        Log('Stage E: disposable downgrade rejected');
        FixtureExit;
        Result := False;
        Exit;
      end;
#endif
      MsgBox(ErrorMessage('{"code":"DOWNGRADE_UNSUPPORTED"}'), mbError, MB_OK);
      Result := False;
      Exit;
    end;
    if (Detected <> 'fresh') and (Detected <> 'interrupted-install') then begin
      Location := JsonString(Reply, 'destination');
      if not AllowedLocation(Location) then begin
        MsgBox('Setup could not verify the installed runtime path.', mbError, MB_OK);
        Result := False;
        Exit;
      end;
      WizardForm.DirEdit.Text := Location;
      MaintenanceMode := Detected;
      MaintenanceCommand := JsonString(Reply, 'uninstallCommand');
      MaintenancePage.CheckListBox.Items.Clear;
      UninstallIndex := -1;
      BackupIndex := -1;
      MaintenanceCanRollback := JsonValue(Reply, 'canRollback') = 'true';
      NeedsLegacyMigration := JsonValue(Reply, 'legacyMigration') = 'true';
      if Detected = 'recover-uninstall' then MaintenancePage.Add('Resume uninstallation')
      else if Detected = 'recover' then begin
        MaintenancePage.Add('Resume interrupted maintenance');
        if MaintenanceCanRollback then MaintenancePage.Add('Restore the previous version');
      end
      else if Detected = 'upgrade' then MaintenancePage.Add('Upgrade Local Station')
      else if Detected = 'retained' then MaintenancePage.Add('Reinstall using retained settings')
      else begin
        MaintenancePage.Add('Repair damaged or missing files');
        MaintenancePage.Add('Reinstall this version');
      end;
      if (MaintenanceCommand <> '') and (Detected <> 'recover') and (Detected <> 'recover-uninstall') then begin
        UninstallIndex := MaintenancePage.CheckListBox.Items.Count;
        MaintenancePage.Add('Uninstall Local Station');
      end;
      if (Detected <> 'recover') and (Detected <> 'recover-uninstall') then begin
        BackupIndex := MaintenancePage.CheckListBox.Items.Count;
        MaintenancePage.Add('Back up the environment encryption key');
      end;
      MaintenancePage.SelectedValueIndex := 0;
#ifdef InstallFixtureId
      if FixtureAuto and FixtureRollback and MaintenanceCanRollback then MaintenancePage.SelectedValueIndex := 1;
#endif
      Exit;
    end;
#ifdef InstallFixtureId
    end;
#endif
    Reply := Exchange('{"operation":"install-prerequisites"}');
    Result := JsonValue(Reply, 'ok') = 'true';
#ifdef InstallFixtureId
    if not Result and FixtureAuto then begin
      Log('Stage D: disposable prerequisites declined ' + JsonValue(Reply, 'code'));
      FixtureExit;
      Exit;
    end;
#endif
    if not Result then MsgBox(ErrorMessage(Reply), mbError, MB_OK);
  end else if PageID = MaintenancePage.ID then begin
    if MaintenancePage.SelectedValueIndex = BackupIndex then MaintenanceAction := 'backup'
    else if MaintenanceMode = 'recover' then begin
      if MaintenanceCanRollback and (MaintenancePage.SelectedValueIndex = 1) then MaintenanceAction := 'rollback'
      else MaintenanceAction := 'recover';
    end
    else if MaintenanceMode = 'recover-uninstall' then MaintenanceAction := 'uninstall'
    else if MaintenancePage.SelectedValueIndex = UninstallIndex then
      MaintenanceAction := 'uninstall'
    else if MaintenanceMode = 'upgrade' then MaintenanceAction := 'upgrade'
    else if (MaintenanceMode = 'retained') or (MaintenancePage.SelectedValueIndex = 1) then MaintenanceAction := 'reinstall'
    else MaintenanceAction := 'repair';
    if MaintenanceAction = 'rollback' then begin
      Result := False;
      if not AuthorizeMaintenance(WizardDirValue, 'restore the previous version', '') then Exit;
      Reply := Exchange(BaseRequest('maint-replace') + ',"version":"{#ProductVersion}","action":"rollback",' +
        '"archiveSha256":"{#PayloadSha256}","archive":' + JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) +
        ',"confirmation":' + JsonQuote(MaintenanceConfirmation) + '}');
      MaintenanceConfirmation := '';
#ifdef InstallFixtureId
      if FixtureAuto and FixtureRollback then begin
        if JsonValue(Reply, 'state') = 'rolled-back' then Log('Stage E: disposable rollback verified')
        else Log('Stage E: disposable rollback rejected ' + JsonValue(Reply, 'code'));
        FixtureExit;
        Exit;
      end;
#endif
      if JsonValue(Reply, 'state') = 'rolled-back' then begin
        MsgBox('The previous version is ready to use.', mbInformation, MB_OK);
        WizardForm.Close;
      end else MsgBox(ErrorMessage(Reply), mbError, MB_OK);
    end else if MaintenanceAction = 'uninstall' then begin
      Result := False;
      Location := Copy(MaintenanceCommand, 2, Length(MaintenanceCommand) - 2);
      if not FileExists(Location) then MsgBox('The registered uninstaller is missing. Use a matching Local Station installer to recover it.', mbError, MB_OK)
      else if not Exec(Location, '', ExtractFileDir(Location), SW_SHOWNORMAL, ewWaitUntilTerminated, Code) then
        MsgBox('Windows could not open the Local Station uninstaller.', mbError, MB_OK)
      else if Code = 0 then WizardForm.Close;
    end;
  end else if PageID = BackupPage.ID then begin
    Result := False;
    if (Length(BackupPage.Values[0]) < 16) or (BackupPage.Values[0] <> BackupPage.Values[1]) then begin
      MsgBox('Enter and confirm the same recovery passphrase of at least 16 characters.', mbError, MB_OK);
      Exit;
    end;
    try
      Reply := Exchange('{"operation":"maint-backup-key","passphrase":' + JsonQuote(BackupPage.Values[0]) + '}');
    finally
      BackupPage.Values[0] := '';
      BackupPage.Values[1] := '';
    end;
    if JsonValue(Reply, 'ok') = 'true' then begin
      MsgBox('The encrypted key backup was read back and verified.' + #13#10 + JsonString(Reply, 'backupFile'), mbInformation, MB_OK);
      WizardForm.Close;
    end else MsgBox(ErrorMessage(Reply), mbError, MB_OK);
  end else if PageID = UpgradeDatabasePage.ID then begin
    Result := (Trim(UpgradeDatabasePage.Values[0]) <> '') and (UpgradeDatabasePage.Values[1] <> '');
    if not Result then MsgBox('Enter the authorized PostgreSQL login for the registered legacy database.', mbError, MB_OK);
  end else if PageID = wpSelectDir then begin
    InvalidatePreview;
    Result := AllowedLocation(WizardDirValue);
    if not Result then MsgBox('Choose a dedicated local NTFS folder within your Windows profile.', mbError, MB_OK)
    else Result := RunPreview;
  end
  else if PageID = wpReady then begin
    if MaintenanceMode <> '' then begin
      Result := AuthorizeMaintenance(WizardDirValue, MaintenanceAction, '');
#ifdef InstallFixtureId
      if not Result and FixtureAuto and FixtureCancel then begin
        Log('Stage E: disposable maintenance cancelled');
        FixtureExit;
      end;
#endif
      Exit;
    end;
    PreviewAccepted := (PreviewInput = ArchiveInput) and (PreviewDestination = WizardDirValue);
#ifdef InstallFixtureId
    if FixtureAuto then begin
      if FixtureReject then RaiseException('Disposable connection was expected to fail.');
      if FixtureCancel then begin
        PreviewAccepted := False;
        Log('Stage D: disposable authorization cancelled');
        FixtureExit;
      end;
      Result := PreviewAccepted;
      Exit;
    end;
#endif
    Result := PreviewAccepted;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Reply, Request: String;
begin
  if MaintenanceMode <> '' then begin
    Result := 'Confirm maintenance before continuing.';
    if (MaintenanceConfirmation = '') or not AllowedLocation(WizardDirValue) then Exit;
    PreparationPage.Show;
    PreparationPageVisible := True;
    try
      PreparationPage.SetText('Preparing Local Station', 'Checking that Local Station is ready to use.');
      PreparationPage.Animate;
      if not FileExists(ExpandConstant('{tmp}\DevStation-runtime.tar')) then ExtractTemporaryFile('DevStation-runtime.tar');
      Request := BaseRequest('maint-replace') + ',"version":"{#ProductVersion}","action":' + JsonQuote(MaintenanceAction) +
        ',"archiveSha256":"{#PayloadSha256}","archive":' + JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) +
        ',"confirmation":' + JsonQuote(MaintenanceConfirmation);
#ifdef InstallFixtureId
      if FixtureAuto and ((FixturePause = 'evacuated') or (FixturePause = 'readiness-failure')) then
        Request := Request + ',"testPause":' + JsonQuote(FixturePause);
#endif
      if NeedsLegacyMigration then
        Request := Request + ',"legacyAuthorization":{"username":' + JsonQuote(Trim(UpgradeDatabasePage.Values[0])) +
          ',"password":' + JsonQuote(UpgradeDatabasePage.Values[1]) + '}';
      Reply := Exchange(Request + '}');
    finally
      MaintenanceConfirmation := '';
      UpgradeDatabasePage.Values[1] := '';
      Request := '';
      PreparationPageVisible := False;
      PreparationPage.Hide;
    end;
    if JsonValue(Reply, 'ok') = 'true' then begin
      Result := '';
      Log('Stage E: verified replacement readiness, milliseconds ' + JsonValue(Reply, 'readinessMilliseconds'));
      Log('Stage E: replacement helper milliseconds ' + JsonValue(Reply, 'operationMilliseconds') +
        ', shutdown and ownership verification milliseconds ' + JsonValue(Reply, 'shutdownMilliseconds'));
    end else Result := ErrorMessage(Reply);
#ifdef InstallFixtureId
    if FixtureAuto and (FixturePause = 'readiness-failure') and (JsonValue(Reply, 'code') = 'FIXTURE_READINESS_FAILURE') then begin
      Log('Stage E: disposable replacement readiness failure');
      FixtureExit;
    end;
#endif
    Exit;
  end;
  Result := 'Go back and check the installation folder before continuing.';
  if not PreviewAccepted or not AllowedLocation(WizardDirValue) or (PreviewInput <> ArchiveInput) or (PreviewDestination <> WizardDirValue) then Exit;
  PreviewAccepted := False;
  PreparationPage.Show;
  PreparationPageVisible := True;
  try
    PreparationPage.SetText('Preparing Local Station', 'Checking that Local Station is ready to use.');
    PreparationPage.Animate;
    Reply := Exchange(BaseRequest('install-configure') + PreviewInput +
      ',"desktop":' + BoolJson(WizardIsTaskSelected('desktop')) + ',"startMenu":' +
      BoolJson(WizardIsTaskSelected('startmenu')) + '}');
  finally
    PreparationPageVisible := False;
    InvalidatePreview;
    PreparationPage.Hide;
  end;
  if JsonValue(Reply, 'ok') = 'true' then begin
    Result := '';
    Log('Stage D: verified runtime readiness, milliseconds ' + JsonValue(Reply, 'readinessMilliseconds'));
  end else Result := ErrorMessage(Reply);
end;

procedure CurStepChanged(Step: TSetupStep);
var
  Reply, Request: String;
begin
  if Step <> ssPostInstall then Exit;
  if not AllowedLocation(WizardDirValue) then RaiseException('The installation folder could not be verified.');
  Request := BaseRequest('install-publish') +
    ',"uninstaller":' + JsonQuote(ExpandConstant('{uninstallexe}')) + ',"version":"{#ProductVersion}"';
  if MaintenanceMode <> '' then Request := BaseRequest('maint-publish') +
    ',"uninstaller":' + JsonQuote(ExpandConstant('{uninstallexe}')) + ',"version":"{#ProductVersion}"';
#ifdef InstallFixtureId
  if FixtureAuto and (MaintenanceMode = '') then Request := Request + ',"testPause":' + JsonQuote(FixturePause);
#endif
  Reply := Exchange(Request + '}');
  ReadyForPublication := JsonValue(Reply, 'ok') = 'true';
  if not ReadyForPublication then RaiseException(ErrorMessage(Reply));
  Log('Stage D: activation committed');
end;

function MayPublish: Boolean;
begin
  Result := ReadyForPublication;
end;

procedure DeinitializeSetup;
begin
  if not ToolsReady or ReadyForPublication or (PreviewDestination = '') then Exit;
  AbandonPreview;
end;

function InitializeUninstall: Boolean;
var
  Helper, Bridge: String;
begin
  Result := False;
  if IsAdmin or not AllowedLocation(ExpandConstant('{app}')) then Exit;
#ifdef InstallFixtureId
  FixtureAuto := ExpandConstant('{param:FIXTUREMAINT}') = '1';
  FixtureCancel := FixtureAuto and (ExpandConstant('{param:FIXTURECANCEL}') = '1');
  if UninstallSilent and not FixtureAuto then Exit;
#else
  if UninstallSilent then Exit;
#endif
  Helper := ExpandConstant('{app}\Maintenance\DevStation.Setup.exe');
  Bridge := ExpandConstant('{app}\Maintenance\DevStation.SetupBridge.dll');
  if (CompareText(GetSHA256OfFile(Helper), '{#SetupHelperSha256}') <> 0) or
     (CompareText(GetSHA256OfFile(Bridge), '{#BridgeSha256}') <> 0) then Exit;
  if not FileCopy(Helper, ExpandConstant('{tmp}\DevStation.Setup.exe'), True) or
     not FileCopy(Bridge, ExpandConstant('{tmp}\DevStation.SetupBridge.dll'), True) then Exit;
  if (CompareText(GetSHA256OfFile(ExpandConstant('{tmp}\DevStation.Setup.exe')), '{#SetupHelperSha256}') <> 0) or
     (CompareText(GetSHA256OfFile(ExpandConstant('{tmp}\DevStation.SetupBridge.dll')), '{#BridgeSha256}') <> 0) then Exit;
  ToolsReady := True;
  Result := True;
end;

procedure CurUninstallStepChanged(Step: TUninstallStep);
var
  Destination, Reply, Code, Notice: String;
  Attempt: Integer;
begin
  if Step <> usUninstall then Exit;
  Destination := ExpandConstant('{app}');
  Notice := '';
  for Attempt := 1 to MaxUninstallAttempts do begin
    Log('DevStation uninstall: checking running services and terminals.');
#ifdef InstallFixtureId
    if FixtureAuto and (Attempt > 1) and (ExpandConstant('{param:FIXTURECANCELREFRESH}') = '1') then
      FixtureCancel := True;
#endif
    if not AuthorizeMaintenance(Destination, 'uninstall', Notice) then begin
      Log('DevStation uninstall: removal did not proceed.');
      Abort;
    end;
    Log('DevStation uninstall: removal authorized.');
#ifdef InstallFixtureId
    if FixtureAuto and (Attempt <= StrToIntDef(ExpandConstant('{param:FIXTURESTALE}'), 0)) then
      MaintenanceConfirmation := 'stale';
#endif
    Reply := Exchange('{"operation":"maint-uninstall","destination":' + JsonQuote(Destination) +
      ',"confirmation":' + JsonQuote(MaintenanceConfirmation) + '}');
    MaintenanceConfirmation := '';
    if JsonValue(Reply, 'ok') = 'true' then begin
      Log('Stage E: runtime removed and protected state retained');
      Log('Stage E: uninstall helper milliseconds ' + JsonValue(Reply, 'operationMilliseconds') +
        ', shutdown and ownership verification milliseconds ' + JsonValue(Reply, 'shutdownMilliseconds'));
      Exit;
    end;
    Code := JsonValue(Reply, 'code');
    Log('DevStation uninstall: helper failed with status ' + Code + '.');
    if Code = 'WORKLOAD_CHANGED' then
      Log('DevStation uninstall: confirmation rejected (' + JsonValue(Reply, 'reason') + ').');
    if (Code <> 'WORKLOAD_CHANGED') or (Attempt = MaxUninstallAttempts) then begin
      SuppressibleMsgBox(ErrorMessage(Reply), mbError, MB_OK, IDOK);
      Abort;
    end;
    Notice := 'The previous shutdown confirmation is no longer valid. Review the refreshed workload before continuing.';
  end;
end;
