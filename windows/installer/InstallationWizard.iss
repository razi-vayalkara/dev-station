var
  DatabasePage: TInputQueryWizardPage;
  TlsPage: TInputFileWizardPage;
  KeyPage: TInputQueryWizardPage;
  AccountRecoveryPage: TInputQueryWizardPage;
  ReviewPage: TOutputMsgWizardPage;
  WorkPage: TOutputProgressWizardPage;
  PreviewInput, Confirmation: String;
  PreviewDestination: String;
  PreviewAccepted, ResumeInstall, ToolsReady: Boolean;
  MaintenanceMode, MaintenanceAction, MaintenanceCommand, MaintenanceConfirmation: String;
  MaintenanceCanRollback: Boolean;
  MaintenancePage: TInputOptionWizardPage;
  BackupPage: TInputQueryWizardPage;
  UpgradeDatabasePage: TInputQueryWizardPage;
  UninstallIndex, BackupIndex: Integer;

#ifdef InstallFixtureId
  #include "InstallationFixture.iss"
#endif

function ExchangeSetup(Helper, Request, Response: String; Capacity: LongWord): LongWord;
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

function Exchange(Request: String): String;
var
  Buffer: String;
  Status: LongWord;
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
  Status := ExchangeSetup(ExpandConstant('{tmp}\DevStation.Setup.exe'), Request, Buffer, 32768);
  if Status <> 0 then Result := '{"ok":false,"code":"SETUP_BRIDGE_FAILED"}'
  else Result := Copy(Buffer, 1, Pos(#0, Buffer) - 1);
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
    Result := 'Setup found existing or interrupted installation state. Use the original build and folder to resume, or contact your DevStation administrator for maintenance.'
  else if (Code = 'OWNERSHIP_UNCERTAIN') or (Code = 'STALE_OWNERSHIP') or (Code = 'PROBE_CLEANUP') then
    Result := 'Setup cannot verify that the DevStation processes stopped. Contact your DevStation administrator before making further changes.'
  else if (Code = 'VERIFIED_BACKUP_REQUIRED') or (Code = 'PROVISIONING_DENIED') then
    Result := 'Setup cannot change this database. Ask your database administrator to review compatibility and backup requirements.'
  else if Code = 'PREVIEW_CHANGED' then
    Result := 'The database changed since the previous preview. Go back, run a new preview and review it again.'
  else if Code = 'WORKLOAD_CHANGED' then
    Result := 'DevStation workloads changed after the preview. Review the current services and terminals again.'
  else if Code = 'SHUTDOWN_IN_DEVSTATION' then
    Result := 'Use DevStation to review and confirm shutdown, then reopen Setup.'
  else if Code = 'DOWNGRADE_UNSUPPORTED' then
    Result := 'This installer is older than the installed version. Use the installed version or a newer compatible installer.'
  else if Code = 'DB_MAINTENANCE_SCHEMA_INCOMPATIBLE' then
    Result := 'The database schema is incompatible with this installer. Ask your database administrator to review the schema and recovery plan.'
  else if (Code = 'SCHEMA_RECOVERY_REQUIRED') or (Code = 'DB_SCHEMA_RECOVERY_REQUIRED') or (Code = 'DB_INCOMPLETE_OR_INTERRUPTED') then
    Result := 'Setup cannot prove migration completion. Keep the backup and previous runtime. Ask your DBA to reconcile the PostgreSQL catalog and Prisma history before resuming.'
  else if (Code = 'BACKUP_BINDING_MISMATCH') or (Code = 'BACKUP_ARCHIVE_MISMATCH') or (Pos('DB_BACKUP_RESTORE_', Code) = 1) then
    Result := 'The backup, restored database or upgrade does not match the original installation. Ask your DBA for a verified archive and restore receipt for this upgrade.'
  else if Code = 'BACKUP_PASSPHRASE_REQUIRED' then
    Result := 'Use a recovery passphrase of at least 16 characters.'
  else if Code = 'DB_AUTHENTICATION_FAILED' then
    Result := 'PostgreSQL rejected the username or password. Check the provisioning credentials and retry.'
  else if (Code = 'DB_SERVER_UNAVAILABLE') or (Code = 'DB_DATABASE_UNAVAILABLE') then
    Result := 'Setup could not reach PostgreSQL. Check the host, port and server access.'
  else if Pos('DB_TLS_', Code) = 1 then
    Result := 'Setup could not verify the PostgreSQL certificate. Check the host name and select the trusted CA certificate.'
  else if Code = 'SHORTCUT_CONFLICT' then
    Result := 'A shortcut with this name already exists. Preserve it and unselect the shortcut in Setup, or ask your DevStation administrator to review the conflict.'
  else if (Code = 'SHORTCUT_PUBLICATION_FAILED') or (Code = 'REGISTRATION_FAILED') then
    Result := 'Windows could not publish the installation entry or shortcut. Use this build and installation folder to resume, or ask your DevStation administrator to review the recovery journal.'
  else if (Code = 'PACKAGE_INTEGRITY') or (Code = 'PACKAGE_EXTRACTION') then
    Result := 'Setup could not verify and extract the packaged runtime. Check available disk space and obtain a verified installer.'
  else
    Result := 'Check the database endpoint, credentials, certificate and permissions, then try again. If setup already changed the database, keep its recovery journal.';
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

function AuthorizeMaintenance(Destination, Action: String): Boolean;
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
  Summary := 'Authorize DevStation to ' + Action + '?' + #13#10#13#10 +
    'Active services ' + JsonValue(Reply, 'services') + #13#10 +
    'Preparing services ' + JsonValue(Reply, 'preparing') + #13#10 +
    'Terminals ' + JsonValue(Reply, 'terminals') + #13#10#13#10 +
    'Setup will request a graceful shutdown. Your database, keys, browser profile, and project files will be preserved.';
#ifdef InstallFixtureId
  if FixtureAuto and (ExpandConstant('{param:FIXTUREMAINT}') = '1') then
    Result := not FixtureCancel
  else
#endif
  Result := MsgBox(Summary, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  if Result then MaintenanceConfirmation := JsonValue(Reply, 'confirmation');
end;

function DatabaseInput: String;
var
  Host, Tls, Ca: String;
  Port: Integer;
begin
  Result := '';
  Host := Lowercase(Trim(DatabasePage.Values[0]));
  Port := StrToIntDef(Trim(DatabasePage.Values[1]), 0);
  if (Port < 1) or (Port > 65535) or (Host = '') or (Trim(DatabasePage.Values[2]) = '') or
    (Trim(DatabasePage.Values[4]) = '') then Exit;
  Ca := 'null';
  if TlsPage.Values[0] <> '' then Ca := JsonQuote(TlsPage.Values[0]);
  Tls := 'verify-full';
  if ((Host = '127.0.0.1') or (Host = '::1')) and (Ca = 'null') then Tls := 'disable';
  Result := ',"archive":' + JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) +
    ',"archiveSha256":"{#PayloadSha256}","endpoint":{"host":' + JsonQuote(Host) +
    ',"port":' + IntToStr(Port) + ',"database":' + JsonQuote(Trim(DatabasePage.Values[4])) +
    ',"tls":' + JsonQuote(Tls) + ',"caSha256":null},"username":' + JsonQuote(Trim(DatabasePage.Values[2])) +
    ',"caSource":' + Ca;
end;

procedure InvalidatePreview;
begin
  Confirmation := '';
  PreviewInput := '';
  PreviewAccepted := False;
  ResumeInstall := False;
end;

function AccountRecoveryInput: String;
begin
  Result := '';
  if AccountRecoveryPage.Values[0] = '' then Exit;
  Result := ',"accountRecovery":{"backup":' + JsonQuote(AccountRecoveryPage.Values[0]) +
    ',"passphrase":' + JsonQuote(AccountRecoveryPage.Values[1]) + ',"cluster":' + JsonQuote(Trim(AccountRecoveryPage.Values[2])) +
    ',"oid":' + JsonQuote(Trim(AccountRecoveryPage.Values[3])) + '}';
end;

function RunPreview: Boolean;
var
  Input, Reply: String;
begin
  Result := False;
  InvalidatePreview;
  Input := DatabaseInput;
  if Input = '' then begin
    MsgBox('Enter the PostgreSQL host, port, username and database name.', mbError, MB_OK);
    Exit;
  end;
  WorkPage.Show;
  try
    WorkPage.SetText('Checking PostgreSQL and the packaged runtime', 'This preview does not change the database.');
    WorkPage.SetProgress(0, 0);
    if not FileExists(ExpandConstant('{tmp}\DevStation-runtime.tar')) then
      ExtractTemporaryFile('DevStation-runtime.tar');
    PreviewDestination := WizardDirValue;
    Reply := Exchange(BaseRequest('install-preview') + Input + ',"password":' + JsonQuote(DatabasePage.Values[3]) + AccountRecoveryInput + '}');
  finally
    WorkPage.Hide;
  end;
  if (JsonValue(Reply, 'ok') <> 'true') or (JsonValue(Reply, 'canProvision') <> 'true') or
     (JsonValue(Reply, 'needsVerifiedBackup') = 'true') then begin
    if JsonValue(Reply, 'ok') = 'true' then Reply := '{"code":"PROVISIONING_DENIED"}';
#ifdef InstallFixtureId
    if FixtureAuto then begin
      Log('Stage D: disposable preview declined ' + JsonValue(Reply, 'code') + ' ' +
        JsonValue(Reply, 'errorType') + ' ' + JsonValue(Reply, 'errorNumber') + ' ' +
        JsonValue(Reply, 'errorTrace'));
      FixtureExit;
      Exit;
    end;
#endif
    MsgBox(ErrorMessage(Reply), mbError, MB_OK);
    Exit;
  end;
  ResumeInstall := JsonValue(Reply, 'state') = 'resume';
  Confirmation := JsonValue(Reply, 'confirmation');
  Result := ResumeInstall or (Length(Confirmation) = 64);
  if not Result then Exit;
  PreviewInput := Input;
  if ResumeInstall then
    ReviewPage.MsgLabel.Caption := 'Setup found the protected configuration for this interrupted installation. ' +
      'Continue to verify the runtime and complete registration and shortcuts.'
  else
    ReviewPage.MsgLabel.Caption := 'PostgreSQL ' + Trim(DatabasePage.Values[0]) + ':' + Trim(DatabasePage.Values[1]) +
      ' / ' + Trim(DatabasePage.Values[4]) + #13#10 +
      'Status ' + JsonValue(Reply, 'classification') + #13#10 +
      'Operations ' + JsonValue(Reply, 'operations') + #13#10 +
      'Migrations ' + JsonValue(Reply, 'migrations') + #13#10#13#10 +
      'Continue to the final confirmation. Setup applies the changes only after you approve them.';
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
    'This unsigned development preview installs DevStation for the current Windows account. ' +
    'Setup requires Google Chrome and access to an existing PostgreSQL 17 or 18 server.';
  MaintenancePage := CreateInputOptionPage(wpInfoBefore, 'Maintain DevStation', 'Choose a maintenance operation',
    'Setup uses the registered runtime path and preserves protected settings and user data.', True, False);
  BackupPage := CreateInputQueryPage(MaintenancePage.ID, 'Back up the environment key', 'Choose a recovery passphrase',
    'The backup contains the encrypted key. Store the backup and passphrase separately.');
  BackupPage.Add('Recovery passphrase', True);
  BackupPage.Add('Confirm recovery passphrase', True);
  UpgradeDatabasePage := CreateInputQueryPage(BackupPage.ID, 'Schema upgrade authorization', 'Provide the verified DBA backup and fresh credentials',
    'Leave these fields empty for binary-only maintenance. A schema upgrade requires the authorized restore receipt, its archive and the recovery passphrase. Setup does not retain either password.');
  UpgradeDatabasePage.Add('Authorized PostgreSQL username', False);
  UpgradeDatabasePage.Add('Authorized PostgreSQL password', True);
  UpgradeDatabasePage.Add('Verified restore receipt path', False);
  UpgradeDatabasePage.Add('PostgreSQL custom-format archive path', False);
  UpgradeDatabasePage.Add('Environment-key recovery passphrase', True);
  DatabasePage := CreateInputQueryPage(wpSelectDir, 'PostgreSQL connection', 'Connect to your PostgreSQL server',
    'Use credentials authorized to provision DevStation. Setup does not store this password.');
  DatabasePage.Add('Host', False);
  DatabasePage.Add('Port', False);
  DatabasePage.Add('Provisioning username', False);
  DatabasePage.Add('Provisioning password', True);
  DatabasePage.Add('Database name', False);
  DatabasePage.Values[0] := '127.0.0.1';
  DatabasePage.Values[1] := '5432';
  DatabasePage.Values[2] := 'postgres';
  DatabasePage.Values[4] := 'devstation';
  TlsPage := CreateInputFilePage(DatabasePage.ID, 'PostgreSQL TLS', 'Verify the database server certificate',
    'Remote connections always verify the certificate and host name. Choose a trusted PEM CA file if needed.');
  TlsPage.Add('CA certificate (optional)', 'PEM certificates (*.pem;*.crt)|*.pem;*.crt|All files|*.*', '.pem');
  AccountRecoveryPage := CreateInputQueryPage(TlsPage.ID, 'Recover on a replacement Windows account', 'Use an authorized encrypted key backup',
    'Leave these fields empty for a new installation. For account recovery, use the original runtime database login issued by your DBA on the PostgreSQL connection page.');
  AccountRecoveryPage.Add('Encrypted environment-key backup path', False);
  AccountRecoveryPage.Add('Recovery passphrase', True);
  AccountRecoveryPage.Add('Original PostgreSQL cluster identifier', False);
  AccountRecoveryPage.Add('Original database OID', False);
  KeyPage := CreateInputQueryPage(AccountRecoveryPage.ID, 'Environment encryption key', 'Import an existing key if authorized',
    'Leave this field empty for a new installation. Import an existing key only with authorization from its owner.');
  KeyPage.Add('Existing base64 environment key (optional)', True);
  ReviewPage := CreateOutputMsgPage(KeyPage.ID, 'Database preview', 'Review the proposed changes', '');
  WorkPage := CreateOutputProgressPage('DevStation setup', 'Please wait');
#ifdef InstallFixtureId
  FixtureReadInput;
#endif
end;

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
  else if PageID = UpgradeDatabasePage.ID then Result := (MaintenanceAction <> 'upgrade') and (MaintenanceAction <> 'recover')
  else Result := (MaintenanceMode <> '') and ((PageID = wpSelectDir) or (PageID = wpSelectTasks) or
    (PageID = DatabasePage.ID) or (PageID = TlsPage.ID) or (PageID = AccountRecoveryPage.ID) or (PageID = KeyPage.ID) or (PageID = ReviewPage.ID));
  if (PageID = KeyPage.ID) and (AccountRecoveryPage.Values[0] <> '') then Result := True;
end;

function NextButtonClick(PageID: Integer): Boolean;
var
  Reply, Detected, Location: String;
  Code: Integer;
begin
  Result := True;
  if PageID = wpWelcome then begin
    MaintenanceMode := '';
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
      if Detected = 'recover-uninstall' then MaintenancePage.Add('Resume uninstallation')
      else if Detected = 'recover' then begin
        MaintenancePage.Add('Resume interrupted maintenance');
        if MaintenanceCanRollback then MaintenancePage.Add('Restore the previous compatible runtime');
      end
      else if Detected = 'upgrade' then MaintenancePage.Add('Upgrade DevStation')
      else if Detected = 'retained' then MaintenancePage.Add('Reinstall using retained settings')
      else begin
        MaintenancePage.Add('Repair damaged or missing files');
        MaintenancePage.Add('Reinstall this version');
      end;
      if (MaintenanceCommand <> '') and (Detected <> 'recover') and (Detected <> 'recover-uninstall') then begin
        UninstallIndex := MaintenancePage.CheckListBox.Items.Count;
        MaintenancePage.Add('Uninstall DevStation');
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
      if not AuthorizeMaintenance(WizardDirValue, 'restore the previous runtime') then Exit;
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
        MsgBox('The previous runtime passed readiness and is available again.', mbInformation, MB_OK);
        WizardForm.Close;
      end else MsgBox(ErrorMessage(Reply), mbError, MB_OK);
    end else if MaintenanceAction = 'uninstall' then begin
      Result := False;
      Location := Copy(MaintenanceCommand, 2, Length(MaintenanceCommand) - 2);
      if not FileExists(Location) then MsgBox('The registered uninstaller is missing. Use a matching DevStation installer to recover it.', mbError, MB_OK)
      else if not Exec(Location, '', ExtractFileDir(Location), SW_SHOWNORMAL, ewWaitUntilTerminated, Code) then
        MsgBox('Windows could not open the DevStation uninstaller.', mbError, MB_OK)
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
    if (UpgradeDatabasePage.Values[0] = '') and (UpgradeDatabasePage.Values[1] = '') and
       (UpgradeDatabasePage.Values[2] = '') and (UpgradeDatabasePage.Values[3] = '') and (UpgradeDatabasePage.Values[4] = '') then Exit;
    Result := (Trim(UpgradeDatabasePage.Values[0]) <> '') and (UpgradeDatabasePage.Values[1] <> '') and
      FileExists(UpgradeDatabasePage.Values[3]) and (Length(UpgradeDatabasePage.Values[4]) >= 16) and
      (FileExists(UpgradeDatabasePage.Values[2]) or (MaintenanceAction = 'recover'));
#ifdef InstallFixtureId
    if FixtureAuto and Result then Exit;
#endif
    if not Result then MsgBox('Provide backup evidence, an authorized PostgreSQL login and the key recovery passphrase.', mbError, MB_OK)
    else Result := MsgBox('Authorize Setup to deploy the verified migrations for this upgrade? Setup checks the bound database and backup after workload shutdown.',
      mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
  end else if PageID = wpSelectDir then begin
    InvalidatePreview;
    Result := AllowedLocation(WizardDirValue);
    if not Result then MsgBox('Choose a dedicated local NTFS folder within your Windows profile.', mbError, MB_OK);
  end else if PageID = AccountRecoveryPage.ID then begin
    if (AccountRecoveryPage.Values[0] = '') and (AccountRecoveryPage.Values[1] = '') and
       (AccountRecoveryPage.Values[2] = '') and (AccountRecoveryPage.Values[3] = '') then Exit;
    Result := FileExists(AccountRecoveryPage.Values[0]) and (Length(AccountRecoveryPage.Values[1]) >= 16) and
      (Trim(AccountRecoveryPage.Values[2]) <> '') and (Trim(AccountRecoveryPage.Values[3]) <> '');
    if not Result then MsgBox('Provide the portable encrypted key backup and its original database identity.', mbError, MB_OK)
    else Result := RunPreview;
  end else if PageID = KeyPage.ID then
    Result := RunPreview
  else if PageID = wpReady then begin
    if MaintenanceMode <> '' then begin
      Result := AuthorizeMaintenance(WizardDirValue, MaintenanceAction);
#ifdef InstallFixtureId
      if not Result and FixtureAuto and FixtureCancel then begin
        Log('Stage E: disposable maintenance cancelled');
        FixtureExit;
      end;
#endif
      Exit;
    end;
    PreviewAccepted := (PreviewInput = DatabaseInput) and (ResumeInstall or (Length(Confirmation) = 64));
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
    if PreviewAccepted then
      PreviewAccepted := MsgBox('Authorize the operations shown on the database preview page and install DevStation?',
        mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES;
    Result := PreviewAccepted;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  KeyImport, Reply, Request: String;
begin
  if MaintenanceMode <> '' then begin
    Result := 'Confirm maintenance before continuing.';
    if (MaintenanceConfirmation = '') or not AllowedLocation(WizardDirValue) then Exit;
    WorkPage.Show;
    try
      WorkPage.SetText('Maintaining DevStation', 'Verifying the replacement package, preserving settings and testing readiness.');
      WorkPage.SetProgress(0, 0);
      if not FileExists(ExpandConstant('{tmp}\DevStation-runtime.tar')) then ExtractTemporaryFile('DevStation-runtime.tar');
      Request := BaseRequest('maint-replace') + ',"version":"{#ProductVersion}","action":' + JsonQuote(MaintenanceAction) +
        ',"archiveSha256":"{#PayloadSha256}","archive":' + JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) +
        ',"confirmation":' + JsonQuote(MaintenanceConfirmation);
#ifdef InstallFixtureId
      if FixtureAuto and ((FixturePause = 'evacuated') or (FixturePause = 'readiness-failure')) then
        Request := Request + ',"testPause":' + JsonQuote(FixturePause);
#endif
      if (MaintenanceAction = 'upgrade') or (MaintenanceAction = 'recover') then begin
        if UpgradeDatabasePage.Values[0] <> '' then
          Request := Request + ',"databaseAuthorization":{"username":' + JsonQuote(Trim(UpgradeDatabasePage.Values[0])) +
            ',"password":' + JsonQuote(UpgradeDatabasePage.Values[1]) + ',"receipt":' + JsonQuote(UpgradeDatabasePage.Values[2]) +
            ',"archive":' + JsonQuote(UpgradeDatabasePage.Values[3]) + ',"passphrase":' + JsonQuote(UpgradeDatabasePage.Values[4]) + '}';
      end;
      Reply := Exchange(Request + '}');
    finally
      MaintenanceConfirmation := '';
      UpgradeDatabasePage.Values[1] := '';
      UpgradeDatabasePage.Values[4] := '';
      Request := '';
      WorkPage.Hide;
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
  Result := 'Review the database preview and explicitly authorize installation.';
  if not PreviewAccepted or not AllowedLocation(WizardDirValue) or (PreviewInput <> DatabaseInput) then Exit;
  PreviewAccepted := False;
  KeyImport := 'null';
  if KeyPage.Values[0] <> '' then KeyImport := '{"mode":"provided","key":' + JsonQuote(KeyPage.Values[0]) + '}';
  WorkPage.Show;
  try
    WorkPage.SetText('Preparing DevStation and testing the installed runtime',
      'Setup verifies the package, applies authorized database changes and checks both local services.');
    WorkPage.SetProgress(0, 0);
    Reply := Exchange(BaseRequest('install-configure') + PreviewInput + ',"confirmation":' + JsonQuote(Confirmation) +
      ',"password":' + JsonQuote(DatabasePage.Values[3]) + ',"keyImport":' + KeyImport +
      ',"desktop":' + BoolJson(WizardIsTaskSelected('desktop')) + ',"startMenu":' +
      BoolJson(WizardIsTaskSelected('startmenu')) + AccountRecoveryInput + '}');
  finally
    DatabasePage.Values[3] := '';
    KeyPage.Values[0] := '';
    AccountRecoveryPage.Values[1] := '';
    KeyImport := '';
    InvalidatePreview;
    WorkPage.Hide;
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
  Exchange('{"operation":"install-abandon","destination":' + JsonQuote(PreviewDestination) +
    ',"manifestSha256":"{#ManifestSha256}","archiveSha256":"{#PayloadSha256}","archive":' +
    JsonQuote(ExpandConstant('{tmp}\DevStation-runtime.tar')) + '}');
end;

function InitializeUninstall: Boolean;
var
  Helper, Bridge: String;
begin
  Result := False;
  if IsAdmin or not AllowedLocation(ExpandConstant('{app}')) then Exit;
#ifdef InstallFixtureId
  FixtureAuto := ExpandConstant('{param:FIXTUREMAINT}') = '1';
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
  Destination, Reply: String;
begin
  if Step <> usUninstall then Exit;
  Destination := ExpandConstant('{app}');
  if not AuthorizeMaintenance(Destination, 'uninstall') then Abort;
  Reply := Exchange('{"operation":"maint-uninstall","destination":' + JsonQuote(Destination) +
    ',"confirmation":' + JsonQuote(MaintenanceConfirmation) + '}');
  MaintenanceConfirmation := '';
  if JsonValue(Reply, 'ok') <> 'true' then RaiseException(ErrorMessage(Reply));
  Log('Stage E: runtime removed and protected state retained');
  Log('Stage E: uninstall helper milliseconds ' + JsonValue(Reply, 'operationMilliseconds') +
    ', shutdown and ownership verification milliseconds ' + JsonValue(Reply, 'shutdownMilliseconds'));
end;
