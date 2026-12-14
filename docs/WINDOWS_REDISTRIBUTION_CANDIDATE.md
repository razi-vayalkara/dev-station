# Windows x64 candidate redistribution

The [historical payload audit](WINDOWS_REDISTRIBUTION_AUDIT.md) covers the original installer. This candidate ships the first-party MIT license and the supplemental third-party, SWC, and Inno Setup notices in the verified runtime. The installer displays the first-party terms, notice index, and pinned Inno Setup terms with the existing Node.js and .NET notices.

## Image requirements

The navigation logo is the sole application `next/image` consumer. It already used the original PNG. The browser icon and Apple touch icon are static Next.js metadata files. Windows Setup, the launcher, and shortcuts use the compiled Windows icon. The application has no dynamic image generator or image optimization route of its own. [Next.js `unoptimized` configuration](https://nextjs.org/docs/app/api-reference/components/image#unoptimized)

The global configuration serves static images directly and makes `/_next/image` return 404. The isolated Windows runtime cold-started with Sharp and its platform packages absent and a module hook that fails on any Sharp lookup. All five primary application routes returned 200 with the direct logo. The three icon routes served their original formats. The Windows packager checks the built image configuration, excludes Sharp and its private payload, and permits only the generic Next.js server trace to mention those files. Application traces still have to resolve. The normal development lockfile and Windows SWC remain available. The independent unused `@vercel/og` exclusion is preserved.

The installed fixture checks application startup with outbound traffic blocked, direct logo and icon responses, the disabled optimizer, and SQLite operations. The installer audit compares the embedded archive and manifest to the verified staging input. Use the [Windows qualification checklist](WINDOWS_DISTRIBUTION_QUALIFICATION.md) to record exact-artifact Windows 11 evidence before preview publication.

## Attribution and source evidence

The post-merge installer for `de80c63` has 19,854 verified manifest entries. Its SWC addon SHA-256 is `d56048f1d21f0a307b93f024a5f1eaf2f7011669a12cb736714b1d2070033aca`. All 258 registry crate paths observed in that binary matched the pinned Cargo release graph for `x86_64-pc-windows-msvc`, Rust nightly `2026-08-20`, and release features `image-extended,tracing/release_max_level_trace`. The updated notice credits the conservative target link inputs, including 550 registry crates, four Git crates, and 46 Next.js workspace crates. It retains upstream crate and Rust notices. [Baseline CI](https://github.com/razi-vayalkara/dev-station/actions/runs/49069970335) · [Pinned native release job](https://github.com/vercel/next.js/blob/54b876b6b161b0ecda19562eb264bec637e60d6d/.github/workflows/build_and_deploy.yml)

The Next.js notice indexes 146 compiled-package manifests in the installer, including 129 with adjacent notices. The supplement verifies 392 registry archives against the Next.js or DevStation lockfiles. It covers the conservative dependency closures of the MCP, Babel, cssnano, and image-size bundles, nine package versions identified in the shipped devtools source map, and the styles imported by DevStation. The retained WebAssembly parser notices remain in the supplement. [Pinned Next.js vendoring recipe](https://github.com/vercel/next.js/blob/54b876b6b161b0ecda19562eb264bec637e60d6d/packages/next/taskfile.js)

The [MPL source companion](WINDOWS_MPL_SOURCE.md) covers seven MPL registry link inputs, three MPL proc-macro inputs, and the `turbopack-lightningcss-napi` workspace crate. This includes `cssparser-color`, `serde-detach`, and `static-self`, which were absent from the binary-path inventory. The registry archives match `Cargo.lock`; the workspace sources and build context match the pinned release tree. None of the release's Cargo patch overrides apply to these MPL packages. [Pinned Next.js lockfile](https://github.com/vercel/next.js/blob/54b876b6b161b0ecda19562eb264bec637e60d6d/Cargo.lock)

The pinned `qstring 0.7.2` crate's README contains the full MIT notice and the attribution `Copyright 2017 Martin Algesten`. The SWC notices now reproduce that text from the archive verified against `Cargo.lock` (SHA-256 `d464fae65fff2680baf48019211ce37aaec0c78e9264c84a3e484717f965104e`). [Versioned README](https://docs.rs/crate/qstring/0.7.2/source/README.md)

## Redistribution requirements

- Preserve applicable copyright, permission and other license notices in the distributed installer and runtime, including Inno Setup attribution and website references. Check the final payload against the audited inventory. Investigate any missing applicable notice or changed component before distribution.
- Under [MPL 2.0 §§3.1–3.4](https://www.mozilla.org/en-US/MPL/2.0/#responsibilities), make the covered source available and tell recipients how to obtain it. Attach the [matching source ZIP](WINDOWS_MPL_SOURCE.md) to the GitHub prerelease, identify it in the release notes and verify its digest against the installed inventory.

## Optional upstream research

The [MIT license](https://opensource.org/license/mit) requires preserving copyright and permission notices. The two Timer adapters (cssnano-simple 3.0.2 and cssnano-preset-simple 4.0.0) credit Joe Haddad and reference the MIT terms in [the vendor notices](../windows/redistribution/NEXT-VENDOR-NOTICES.txt). The [SWC notices](../windows/redistribution/SWC-THIRD-PARTY-LICENSES.txt) record the declared authors and MIT terms for parcel_sourcemap 2.1.1, seahash 4.1.0 and st-map 0.2.0. The current audit identifies no specific omitted copyright text for these five inputs. Author metadata does not establish copyright ownership.

Upstream confirmation and exact SWC link or ncc module maps could refine the conservative inventories. Neither a reply nor a waiting period is a condition of these licenses. Retain the existing coverage and incorporate any applicable original notice identified later. [Next.js discussion](https://github.com/vercel/next.js/discussions/99462)
