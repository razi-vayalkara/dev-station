# Windows x64 candidate redistribution

The [historical payload audit](WINDOWS_REDISTRIBUTION_AUDIT.md) covers the original installer. This candidate ships the first-party MIT license and the supplemental third-party, SWC, and Inno Setup notices in the verified runtime. The installer displays the first-party terms, notice index, and pinned Inno Setup terms with the existing Node.js and .NET notices.

## Image requirements

The navigation logo is the sole application `next/image` consumer. It already used the original PNG. The browser icon and Apple touch icon are static Next.js metadata files. Windows Setup, the launcher, and shortcuts use the compiled Windows icon. The application has no dynamic image generator or image optimization route of its own. [Next.js `unoptimized` configuration](https://nextjs.org/docs/app/api-reference/components/image#unoptimized)

The global configuration serves static images directly and makes `/_next/image` return 404. The isolated Windows runtime cold-started with Sharp and its platform packages absent and a module hook that fails on any Sharp lookup. All five primary application routes returned 200 with the direct logo. The three icon routes served their original formats. The Windows packager checks the built image configuration, excludes Sharp and its private payload, and permits only the generic Next.js server trace to mention those files. Application traces still have to resolve. The normal development lockfile and Windows SWC remain available. The independent unused `@vercel/og` exclusion is preserved.

The installed fixture checks application startup with outbound traffic blocked, direct logo and icon responses, the disabled optimizer, and SQLite operations. The installer audit compares the embedded archive and manifest to the verified staging input. Use the [Windows qualification checklist](WINDOWS_DISTRIBUTION_QUALIFICATION.md) to record exact-artifact Windows 11 evidence before preview publication.

## Attribution and source evidence

The shipped SWC notice lists 258 registry crates identified by versioned source paths in the actual Windows x64 addon, plus the embedded MDX fork. Registry archives match the pinned Next.js 16.4.6 lockfile checksums. The notice includes upstream terms and versioned source for the identified MPL-2.0 crates, including `cssparser`, `dtoa-short`, `lightningcss`, and `parcel_selectors`. The existing JavaScript vendor and font notices remain in the installer. Sharp, libvips, their transitive native libraries and their license files are excluded from this candidate. [Pinned Next.js lockfile](https://github.com/vercel/next.js/blob/54b876b6b161b0ecda19562eb264bec637e60d6d/Cargo.lock) · [MPL 2.0](https://www.mozilla.org/en-US/MPL/2.0/)

## Remaining release checks

- Verify the availability of the matching MPL source alongside the eventual installer download. The pinned archives supply verified source for the identified crates.
- Confirm the remaining Next.js vendor notices and the complete linked SWC inventory with release-matched upstream evidence. An embedded-path inventory can miss code compiled without a source-path string. The query-string and Parcel source-map crates declare MIT and authors in their archives. Separate copyright files were unavailable at the referenced revisions. [Next.js upstream discussion](https://github.com/vercel/next.js/discussions/99462)
- Qualify the exact unsigned preview offline on Windows 11. Confirm the selected signing provider's treatment of the Inno-generated stub and retained third-party binaries before signed production distribution. [Preview procedure](WINDOWS_UNSIGNED_PREVIEW.md) · [SignPath terms](https://signpath.org/terms)
