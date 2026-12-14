# PR #54 Installer reliability and timeout handling

The normal-priority Windows 11 Evaluation VM run used the audited installer from `606b937`. The wizard began unpacking its embedded archive at 06:51:14.784 UTC. Windows Security recorded the setup helper starting at 06:51:34.800 UTC, followed by `tar.exe` at 06:51:37.235 UTC. The 20.016 seconds before helper creation include Inno's embedded archive extraction. The 2.435 seconds before tar creation include helper initialization, archive authentication and setup of the staging directory.

Tar exited successfully after 42.416 seconds. The helper then spent another 322.265 seconds checking the staged inventory. Its exit coincided with the native bridge returning Win32 `ERROR_TIMEOUT` (1460). Inno reported the generic `SETUP_BRIDGE_FAILED` during `install-preview`. The helper's 360-second cancellation token did not interrupt the synchronous per-file validation loop. The bridge's 370-second wait ended the exchange and closed the helper job. [VM qualification report](../WINDOWS_DISTRIBUTION_QUALIFICATION.md)

On the hosted Windows runner for the same merge, the similar-sized fresh lifecycle fixture completed initial installation in 51.304 seconds and reported launcher readiness in 2.297 seconds. The hosted fixture used its own package and account. [Hosted fresh and publication job](https://github.com/razi-vayalkara/dev-station/actions/runs/49200050027/job/151358416220)

Fresh package operations report archive authentication, extraction, file verification, configuration, readiness and cleanup. Verification keeps the size and SHA-256 checks and uses checked file handles with bounded reads and cancellation checks. Only fresh package operations receive the 20-minute helper budget. The bridge retains a 370-second limit on silence and a 1,210-second absolute limit for package operations. Other operations retain their existing deadlines.

Cancelling the preview ends the setup helper job before deleting verified staged contents. The cancelled journal records the outcome and permits a fresh retry. The hosted fresh fixture exercises in-progress cancellation, confirms that no payload, activation or SQLite state remains, and then completes a fresh install.

Manual Windows qualification, the laptop black-screen investigation and redistribution licensing remain release blockers. [Uninstall investigation](PR-53-installer-ux-uninstall-safety.md) · [Redistribution audit](../WINDOWS_REDISTRIBUTION_AUDIT.md)
