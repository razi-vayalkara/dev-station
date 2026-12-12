# Code signing policy

DevStation is preparing for trusted Windows signing through SignPath Foundation. The public unsigned preview and the signed production lane have separate release procedures. The preview should be labeled unsigned in its release notes. A SHA-256 match checks download integrity. A production download also requires valid Authenticode with the documented publisher and timestamp.

## Maintainer and approvals

The repository maintainer is [Razi Vayalkara](https://github.com/razi-vayalkara). Independent release and signing approvers will be named after they agree to the role. Before applying, record committers, reviewers and signing approvers, require MFA on GitHub and SignPath, and demonstrate independent promotion and publication review. Each production signing request requires a manual approval. Add provider attribution and the expected certificate publisher here and on Releases after acceptance. [SignPath Foundation terms](https://signpath.org/terms)

## Signed production

Production requires a reviewed promotion, passing CI on the exact release SHA, a verified runtime artifact, isolated signing credentials and a separate protected publication approval. Sign first-party launcher and helper binaries and the Setup bridge before compiling the final installer. Sign and SHA-256 timestamp the finished installer. Verify the expected publisher, signature and final digests. Qualify the exact signed installer on a clean Windows machine. Preserve upstream binaries and signatures. Record the source commit, CI run, signing request IDs and asset digests.

After acceptance, use SignPath's trusted GitHub build system with GitHub-hosted runners, a pinned action, protected signing credentials and artifact IDs tied to the reviewed release commit. Submit the first-party binaries as a ZIP for the first signing request. Compile Inno Setup with those signed binaries and submit the resulting Setup EXE as a PE artifact for the second request. Confirm cross-run artifact origin handling before using a separately dispatched signing job. Submit from the originating protected run if required, reusing its compiled runtime. Validate the PE product and version metadata across first-party files and confirm the generated uninstaller treatment with SignPath. Keep signing approval separate from the production publication approval. [SignPath GitHub integration](https://docs.signpath.io/trusted-build-systems/github) · [Artifact configuration](https://docs.signpath.io/artifact-configuration/reference)

See the [privacy policy](PRIVACY.md), [preview procedure](WINDOWS_UNSIGNED_PREVIEW.md), and [release operations](WINDOWS_RELEASE_OPERATIONS.md).
