var
  FixtureAuto, FixtureReject, FixtureCancel, FixtureRollback, FixtureFinishChecked: Boolean;
  FixturePause: String;
  FixtureLastPage: Integer;

function FixtureOpenPipe(Path: String; Access, Share: LongWord; Security: UInt64;
  Creation, Flags: LongWord; Template: THandle): THandle;
  external 'CreateFileW@kernel32.dll stdcall';
function FixtureRead(Pipe: THandle; Data: String; Size: LongWord;
  var Received: LongWord; Overlapped: UInt64): Boolean;
  external 'ReadFile@kernel32.dll stdcall';
function FixtureClose(Pipe: THandle): Boolean;
  external 'CloseHandle@kernel32.dll stdcall';
function FixturePost(Window: HWND; Message: LongWord; WParam, LParam: LongWord): Boolean;
  external 'PostMessageW@user32.dll stdcall';

procedure FixtureReadInput;
var
  Pipe: THandle;
  Buffer, Input: String;
  Size: LongWord;
  Values: TStringList;
begin
  FixtureAuto := ExpandConstant('{param:FIXTUREAUTO}') = '1';
  FixtureLastPage := -1;
  if not FixtureAuto then Exit;
  Pipe := FixtureOpenPipe('\\.\pipe\DevStation.StageD.{#InstallFixtureId}', $80000000, 0, 0, 3, 0, 0);
  if Pipe = THandle(-1) then RaiseException('Disposable setup pipe is unavailable.');
  try
    Input := '';
    repeat
      SetLength(Buffer, 1024);
      if not FixtureRead(Pipe, Buffer, 2048, Size, 0) then Break;
      if (Size mod 2 <> 0) or (Length(Input) + Size div 2 > 8192) then
        RaiseException('Invalid disposable setup message.');
      Input := Input + Copy(Buffer, 1, Size div 2);
    until Size = 0;
  finally
    FixtureClose(Pipe);
  end;
  Values := TStringList.Create;
  try
    Values.Text := Input;
    if (Values.Count <> 9) and ((Values.Count <> 13) or (Values[12] <> 'end')) then
      RaiseException('Invalid disposable setup fields.');
    DatabasePage.Values[0] := Values[0];
    DatabasePage.Values[1] := Values[1];
    DatabasePage.Values[2] := Values[2];
    DatabasePage.Values[3] := Values[3];
    DatabasePage.Values[4] := Values[4];
    TlsPage.Values[0] := Values[5];
    KeyPage.Values[0] := Values[6];
    FixtureReject := Values[7] = 'reject';
    FixtureCancel := Values[7] = 'cancel';
    FixtureRollback := Values[7] = 'rollback';
    FixturePause := Values[8];
    if (Values.Count = 13) and (Values[9] <> '') then begin
      UpgradeDatabasePage.Values[0] := Values[2];
      UpgradeDatabasePage.Values[1] := Values[3];
      UpgradeDatabasePage.Values[2] := Values[9];
      UpgradeDatabasePage.Values[3] := Values[10];
      UpgradeDatabasePage.Values[4] := Values[11];
    end;
  finally
    Values.Clear;
    Values.Free;
    Input := '';
    Buffer := '';
  end;
end;

procedure FixtureExit; forward;

function FixtureFinish(PageID: Integer): Boolean;
var
  Pipe: THandle;
  Buffer: String;
  Count: LongWord;
begin
  Result := FixtureAuto and ReadyForPublication and (PageID = wpFinished);
  if not Result or FixtureFinishChecked then Exit;
  FixtureFinishChecked := True;
  if ExpandConstant('{param:FIXTURECHECKFINISH}') = '1' then begin
    Pipe := FixtureOpenPipe('\\.\pipe\DevStation.StageD.{#InstallFixtureId}.finish', $80000000, 0, 0, 3, 0, 0);
    if Pipe = THandle(-1) then RaiseException('Disposable Finish checkpoint is unavailable.');
    try
      SetLength(Buffer, 1);
      if not FixtureRead(Pipe, Buffer, 2, Count, 0) or (Count <> 2) or (Buffer <> '1') then
        RaiseException('Disposable Finish checkpoint was cancelled.');
    finally
      FixtureClose(Pipe);
    end;
  end;
  Log('Disposable setup completed the wizard transaction');
end;

procedure CurPageChanged(PageID: Integer);
begin
  if not FixtureAuto or (PageID = FixtureLastPage) then Exit;
  if (PageID = wpWelcome) or (PageID = wpInfoBefore) or (PageID = MaintenancePage.ID) or (PageID = wpSelectDir) or (PageID = DatabasePage.ID) or
    (PageID = UpgradeDatabasePage.ID) or (PageID = TlsPage.ID) or (PageID = AccountRecoveryPage.ID) or
    (PageID = KeyPage.ID) or (PageID = ReviewPage.ID) or
    (PageID = wpSelectTasks) or (PageID = wpReady) then begin
    FixtureLastPage := PageID;
    if not FixturePost(WizardForm.NextButton.Handle, $00F5, 0, 0) then
      RaiseException('Could not progress the disposable installer.');
  end;
end;

procedure CancelButtonClick(CurPageID: Integer; var Cancel, Confirm: Boolean);
begin
  if FixtureAuto then begin
    Cancel := True;
    Confirm := False;
  end;
end;

procedure FixtureExit;
begin
  if not FixturePost(WizardForm.Handle, $0010, 0, 0) then
    RaiseException('Could not close the disposable installer.');
end;
