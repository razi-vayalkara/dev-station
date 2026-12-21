# Windows code signing policy

Local Station distributes unsigned Windows x64 installers through GitHub Releases. Code signing, SignPath approval and Microsoft Store distribution are optional future work. Stable releases are governed by the [Windows release operations](WINDOWS_RELEASE_OPERATIONS.md) procedure.

Windows may show an unknown publisher or SmartScreen warning. The download page identifies the unsigned installer and includes SHA-256 checksums. Recipients should verify the official download against the published digest and keep Windows security protections enabled. A matching checksum establishes integrity against that digest.

The existing signed sandbox is available for isolated signing experiments. If public signing is introduced, document the expected publisher, certificate verification, timestamping and protected credential handling before changing distribution policy. Sign and qualify the exact distributed artifact, and preserve upstream signatures and third-party notices.
