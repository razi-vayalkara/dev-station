# PR #53 Installer UX and Uninstall Safety

## December 14 laptop incident

- The installed launcher logged `UNGRACEFUL_CLEANUP_VERIFIED` at 00:01:04 IST. Its daemon exited with code 1 and its web process exited with code 0. The log establishes that the launcher's runtime jobs were empty at that point. It does not identify what requested shutdown or why the daemon exited with code 1.
- Reliability Monitor and Application events recorded crashes in Chrome, Brave, WebView2, VS Code, and Windows Settings between 00:01 and 00:05. Neither recorded Chrome crash PID matched the recorded DevStation Chrome root. The available records do not establish parentage for those crashed Chrome processes.
- System event 6008 reported an unexpected shutdown at 00:17:06. The machine recorded Kernel-Power event 41 at 00:28:46 with a nonzero power-button timestamp and no bugcheck code. These records establish an unclean shutdown. [Microsoft's Event 41 guidance](https://learn.microsoft.com/en-us/troubleshoot/windows-client/performance/event-id-41-restart)
- The available uninstaller log is from a December 5 disposable fixture and shows successful removal. No incident uninstall log or process start and exit events were available for correlation. The black-screen cause remains open.

## Shutdown review and verification

The maintenance helper verifies consent with the running launcher and waits for its exclusive writer lease before removing runtime files. The launcher and native supervisors bind runtime, service, and terminal children to their own Job Objects. Chrome starts separately with a dedicated profile. The reviewed maintenance path has no browser-wide shutdown or termination by executable name.

The updated lifecycle fixture checks the active launcher's exact graceful cleanup record and verifies that the service and PowerShell process survive cancellation and exit after accepted removal. It previously accepted a cleanup record from an earlier probe or an ungraceful shutdown. The fixture and interactive qualification still require a disposable Windows VM. Add a regression case for the black-screen defect once its cause is identified.

Fresh Setup uses the standard Install action after checking the installation folder and package. It prepares local data, protected settings, and bundled components automatically. The notice page and legacy-only migration authorization remain in the wizard.
