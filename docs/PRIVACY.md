# Privacy policy

DevStation is designed for a trusted local Windows account. The installed web UI and daemon bind to loopback. The web service authenticates its daemon requests, and browser-facing handlers check the local host and request origin. Other software under the same account can have access to that account's files and processes. [Security boundaries](ARCHITECTURE.md)

## Local data

- DevStation stores registered project paths, service settings and environment profiles in per-user SQLite state. Environment secrets are encrypted and the installed configuration is protected for the Windows user. Database and key backups may contain sensitive material and should be stored securely.
- Service output, terminal input and output, process names, IDs, listening addresses and ports, and local file paths can be visible in the application. Logs and terminal replay have bounded retention. Output from your own programs can include credentials or personal data. Review it before copying or sharing it.
- The launcher uses a separate local Chrome profile. The installer can create shortcuts and an Apps & Features entry. Uninstall retains application state so it can be used on reinstall. Keep or remove retained data deliberately, following the maintenance guide. [Database and maintenance](DATABASE.md)

## Network and third-party services

Chrome and user-launched services or PowerShell commands may connect to the network under their own settings and permissions. Legacy migration connects to a PostgreSQL endpoint supplied by the user. Build tools fetch pinned dependencies and assets, including fonts during the build. GitHub handles repository and release activity under its own privacy policy. [Chrome privacy](https://www.google.com/chrome/privacy/) · [GitHub privacy](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement)

Installed-build network behavior still needs clean-machine qualification. The loopback design and build configuration do not establish a zero-egress or zero-telemetry guarantee. Before a public preview, record observed destinations separately for Setup, the DevStation runtime, Chrome and user-selected actions. If DevStation transfers user data to a destination the user did not specify, document that behavior, display the policy in Setup and provide an installation option to disable it. [Windows qualification](WINDOWS_DISTRIBUTION_QUALIFICATION.md) · [SignPath privacy conditions](https://signpath.org/terms)
