# PR #54 Installer reliability and timeout handling

The normal-priority Windows 11 Evaluation VM run used the audited installer from `606b937`. The wizard began unpacking its embedded archive at 06:51:14.784 UTC. Windows Security recorded the setup helper starting at 06:51:34.800 UTC, followed by `tar.exe` at 06:51:37.235 UTC. The 20.016 seconds before helper creation include Inno's embedded archive extraction. The 2.435 seconds before tar creation include helper initialization, archive authentication and setup of the staging directory.

Tar exited successfully after 42.416 seconds. The helper then spent another 322.265 seconds checking the staged inventory. Its exit coincided with the native bridge returning Win32 `ERROR_TIMEOUT` (1460). Inno reported the generic `SETUP_BRIDGE_FAILED` during `install-preview`. The helper's 360-second cancellation token did not interrupt the synchronous per-file validation loop. The bridge's 370-second wait ended the exchange and closed the helper job.

On the hosted Windows runner for the same merge, the similar-sized fresh lifecycle fixture completed initial installation in 51.304 seconds and reported launcher readiness in 2.297 seconds. The hosted fixture used its own package and account. [Hosted fresh and publication job](https://github.com/razi-vayalkara/dev-station/actions/runs/49200050027/job/151358416220)

Fresh package operations report archive authentication, extraction, file verification, configuration, readiness and cleanup. Verification keeps the size and SHA-256 checks and uses checked file handles with bounded reads and cancellation checks. Fresh and maintenance package operations receive the 20-minute helper budget. The bridge retains a 370-second limit on silence and a 1,210-second absolute limit for package operations. Other operations retain their existing deadlines.

Cancelling the preview ends the setup helper job before deleting verified staged contents. The cancelled journal records the outcome and permits a fresh retry. The hosted fresh fixture exercises in-progress cancellation, confirms that no payload, activation or SQLite state remains, and then completes a fresh install.

## Uninstall confirmation

The Windows 11 VM's uninstall log for head `2360ade` recorded the workload prompt at 13:57:54.608 and the user's Yes at 14:42:27.305 on December 14. The launcher issued a two-minute confirmation. By the time Setup submitted it, the confirmation had expired before the daemon could compare the workload revision. The launcher log shows that the same generation stayed running through the rejection and accepted a subsequent shutdown at 14:57:52. The helper collapsed the expired confirmation into `WORKLOAD_CHANGED`, and Inno displayed it as a runtime exception.

Uninstall requests a new preview and consent once after a stale confirmation. Declining the refreshed prompt aborts removal. A second rejection or an unavailable launcher gives a normal error dialog and stops Inno before it removes files. The launcher distinguishes expired and superseded consent from a daemon revision mismatch. The daemon still checks the service and terminal revision before closing admission, and Setup still verifies process ownership and clean shutdown before removing the runtime.

The patched local installer passed the embedded archive audit and the standard-user Windows 11 VM uninstall checks. In separate attempts, the VM let the original consent expire, then declined or accepted the refreshed prompt. Declining preserved the installation and running workloads. Accepting removed the installation after verified graceful shutdown. Independent Chrome, Explorer, and a development server stayed responsive, and the SQLite database remained on disk.

## Retained reinstall and preview decision

The first retained reinstall exhausted the old 360-second helper budget in **maint-replace**. Maintenance detection, replacement and publication now use the same bounded package progress and cancellation path as fresh installation. Short operations, including uninstall, keep their existing deadlines.

On DevStation-QA the [verified Windows installer for ced8f6d](https://github.com/razi-vayalkara/dev-station/actions/runs/49306633355) completed replacement in 360.517 seconds and committed activation. A direct API check confirmed the original project, service and decrypted test setting. The initial observer read the wrong field in the service list. Hosted tests also verified that declining renewed consent or rejecting it twice leaves the installation intact.

The original [laptop black-screen incident](PR-53-installer-ux-uninstall-safety.md) remains unexplained. Subsequent uninstalls on the laptop and disposable Windows VM did not reproduce it. The maintainer accepted the safety evidence for the experimental preview. Reopen the investigation if it recurs.
