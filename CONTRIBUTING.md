# Contributing to Local Station

Local Station is a Windows-first tool for developing on a trusted local machine. Use GitHub issues for feature requests and ordinary bugs. Follow the [security policy](SECURITY.md) for vulnerabilities and the [code of conduct](CODE_OF_CONDUCT.md) when participating.

## Make a change

1. Start from the intended base branch and keep each pull request focused. Read [the development workflow](docs/DEVELOPMENT_WORKFLOW.md) and follow [AGENTS.md](AGENTS.md) when using coding agents.
2. Use the Windows setup in the [README](README.md). Run the smallest existing checks that cover the change and use disposable services, profiles, ports and databases. Run the packaging checks when changing what is shipped.
3. Submit a pull request with the intended behavior, relevant test results and any checks you could not run. Include sanitized diagnostics or screenshots when useful. Keep credentials, personal paths, database copies, browser profiles and generated binaries out of the PR.
4. Submit your original contributions under Local Station's [MIT License](LICENSE). Identify any imported code, assets and dependencies with their upstream sources and licenses. Preserve upstream notices and ask the maintainer about unclear redistribution terms before including that material.

The maintainer reviews contributions before merge. Changing release workflows, installer inputs or signing policy requires explicit review. See the [code signing policy](docs/CODE_SIGNING_POLICY.md) for the release approval process.
