# Local Station Design System

## Service command editors

Keep technology evidence compact below the working directory. Use searchable popovers for executables and commands, with explicit custom options and structured argument editing. Group launcher choices by recommendation and resolution status.

Use one outer border for the pre-command editor. Space the rows without dividers, header tint or individual row fills. Keep the ghost drag handle on the left, the ghost removal action on the right and the ghost Add pre-command action centered. Stack selectors within each row at narrow widths. Support arrow-key reordering from the drag handle and restore focus after removal.

## Preparation status

Show Preparing with the existing amber transition style in compact service rows and the Service Overview. Keep progress in the status text, for example "Pre-command 2 of 3 (1 complete)." Advance the completed count after the job has exited successfully. Keep Stop and View logs available while preparing. Keep failure text near the existing actions and let it wrap within the row. Use the existing runtime rows and Service Logs workspace for preparation output.

## Development Ports

The Ports sidebar shares the 256 px desktop width, right border and temporary mobile drawer of Projects. Each row has a listening indicator, monospace port number and truncated owner label. Search filters visible rows while the selected context stays in place. The compact header spans the available main width and keeps ghost actions labeled and wrapped. The existing Port Details dialog primitives bound endpoint lists and restore focus to Details. Kill port uses a labeled ghost button in the Ports navbar.

Ports maximizes the shared workspace within the area below the selected context. The primary rail, contextual sidebar and status bar keep their usual geometry. The empty workspace centers its content in the available route area. See [PR-25](prs/PR-25-development-ports-workspace.md).

## Service Overview actions

The service heading uses a ghost-styled link for Back to project services. It keeps the arrow icon, visible label, and keyboard focus treatment.

Service Overview uses the same semantic border, radius, and padding as Root Directory. The working directory follows the existing runtime metadata. One semantic divider sits directly above the left-aligned action group. Start, Stop, Restart, View logs, Environment variables, Edit service, and Remove service use default-size shadcn ghost buttons with icons and visible sentence-case labels. The buttons wrap in the available workspace at a consistent gap and retain the shared ghost hover and focus-visible styles. Compact service rows keep their icon buttons, service-specific accessible names, and tooltips. See [PR-24 Service Overview Action Refinements](prs/PR-24-service-overview-actions.md).

## Service discovery sections (PR-21)

The flat service details workspace places Technology Stack, Available Commands and Detected Files between Overview and Configuration. Keep version provenance and scan status visible, wrap long paths and task names, and use an explicit Copy action for accurate invocation previews. Use the existing button, input, color and typography tokens. See [PR-21 service discovery presentation](prs/PR-21-service-stack-discovery.md).

## Home welcome presentation

The Home route centers the full, left-aligned welcome column in the available main scroll area, whose height changes with the bottom workspace. Auto margins consume free space when the welcome group fits and collapse when space is short, allowing scrolling from the heading. Its Local Station introduction, Start links, and Recent rows use semantic foreground and muted colors, compact Lucide icons, and visible focus rings. The Create Project and Add Existing Project controls are buttons with lightweight text-action styling. Recent links show the current project name and a truncated monospace root path. The rail begins with a House icon labeled Home; Local Station branding remains in the contextual sidebar. Home adds no dashboard cards, decorative illustration, or second project listing.

## Application shell

Use the shared application shell for every product route. It fills the dynamic viewport without document scrolling: navigation remains above the scrollable main region and the status bar remains below it. Page components should use the height supplied by the shell and must not add viewport-height calculations or fixed offsets. Nested flex layouts that own internal scrolling need `min-h-0`; intentional terminal, log, picker, and long-dialog scroll regions remain local to those components.

## Settings and diagnostics

Settings use the existing card, form, semantic color, focus-ring, typography, and responsive grid conventions. Editable browser preferences are grouped separately from read-only diagnostics and environment-managed connection information. Radix Nova Select controls group theme, picker, terminal, service, and log filter choices. Switch controls handle boolean settings, RadioGroup handles port-owner selection, and Textarea handles project descriptions. The shared picker uses Input, Button and Dialog. xterm retains its specialized keyboard surface.

## Existing foundation

The generated shadcn setup is the source of truth and must be extended rather than replaced. `components.json` records the `radix-nova` style produced by the existing b24 setup, React Server Components, TypeScript, Tailwind CSS variables, neutral base color, subtle menu accent, and Lucide as the icon library. Its aliases and registry settings remain unchanged unless a reviewed requirement demands a migration.

Tailwind CSS 4 imports `tailwindcss`, `tw-animate-css`, and `shadcn/tailwind.css` from `app/globals.css`. Light and dark palettes use semantic OKLCH variables. The current radius is `0.45rem` with generated scaled radius tokens.

Typography is generated in the root layout:

- Inter is the sans and heading family through `--font-sans`.
- Geist Mono is the code, terminal-adjacent, and tabular technical family through `--font-mono`.
- Existing font loading and variables are preserved. Any cleanup of the unused `Geist` import is a small reviewed change, not a font redesign.

## Principles

- Minimal, clean, and professional.
- Compact enough for developer workflows without sacrificing target size or readability.
- Status-dense but calm: hierarchy comes from spacing, type, borders, and semantic color.
- Accessible by keyboard and assistive technology.
- Responsive across normal desktop windows and narrower layouts.
- Functional decoration only: avoid unnecessary gradients, shadows, glass effects, oversized radii, or ornamental motion.

## Themes and tokens

Support light, dark, and system themes through `next-themes`. System is the default. The existing class-based dark variant and generated tokens stay intact.

Components consume semantic tokens such as `background`, `foreground`, `card`, `popover`, `primary`, `secondary`, `muted`, `accent`, `destructive`, `border`, `input`, and `ring`; they must not hardcode palette values for ordinary UI. Add new semantic tokens only for repeated product meaning that cannot be expressed clearly with the existing set. Runtime status colors should be accessible in both themes and paired with text or icons.

Sidebar variables style the primary navigation rail and contextual Projects sidebar in both themes.

## Layout

Project details, Settings, and route-level loading or error content fill the available main workspace width after the shell's responsive padding. Home keeps its centered welcome column. Dialogs, individual controls, and readable prose retain content-appropriate widths. Root Directory and Services share a semantic one-pixel border, the `rounded-xl` radius, and the workspace background. The Services header has a divider below it, and flat service rows have single dividers between them. The last row ends at the container border. Loading, error, and empty states share that outer boundary.

The project Services list uses compact horizontal rows with name, category, runtime status, the running environment when present, and icon-only controls. Play, Square, Rotate, Eye, FileText, Braces, Pencil, and Trash controls share the application TooltipProvider and have service-specific accessible names. Inspect Port and Open Application remain available where applicable. Braces opens the shared Environment Variables dialog from the row or the service details route. The Services header groups the project-scoped execution-environment selector, bulk actions, and Add Service. Service information and actions can wrap on narrow screens.

Root Directory places Edit Project and Remove Project beside the path. The icon buttons switch to an ellipsis menu below 360 px of container content width, measured inside the border and padding. Open Terminal and Copy Path are labeled ghost buttons below the directory metadata, in that order. Both can wrap within the container.

The application uses a compact 56 px icon-only primary navigation rail with Projects and Ports above Theme and Settings. A contextual Projects sidebar uses compact rows and an independently scrollable project list. Long project names truncate within the list column so row actions stay within the sidebar. The full name is available in the project link text and title. Create Project and Add Project sit above the project list and share the 36 px project-row height, spacing, and focus treatment. The main workspace header uses shadcn breadcrumbs with 14 px regular text, muted ancestors, and a foreground current page. The Ports navbar owns the Kill port action. At 1024 px and above the Projects sidebar is inline, fixed at 256 px including its semantic right border, and collapsible; below 1024 px it opens as a temporary Dialog drawer without changing the desktop collapsed preference. In dark mode, the base application background resolves to the existing sidebar background token; Light mode retains its established background.

Below the navbar, a compact status bar places daemon connectivity and relevant local runtime information on the left and the sole global Terminal workspace control on the far right. The former “Local control plane” label is omitted. Connected uses a theme-aware emerald foreground, connecting and degraded use amber, disconnected uses the destructive foreground, and not configured inherits the neutral muted foreground; icons and text labels remain present so color is never the only signal. The subtle ghost-style Terminal control remains labeled and reachable at narrow widths, uses shared presentation state for active styling, switches contextual Logs back to Terminal, and collapses when Terminal is already active. Its behavior is consistent across supported application pages; the removed `/terminal` path has no route-specific control state. Use View logs on a project service or select a verified port with captured output to open Service Logs. Main content uses a bounded readable width for forms and can expand for tables, logs, and terminal surfaces. Project-specific navigation is contextual and horizontal or section-based.

The global bottom workspace is non-modal and in-flow inside the fixed application workspace. Its thin top separator supports pointer and keyboard resizing, plus double-click or focused Enter reset to the 320 px default. Maximization removes route content from flex allocation so the workspace exactly fills the area between navigation and status; Restore returns the prior normal height. Explicit collapse uses a compact ChevronDown action, clears temporary service-log presentation context, and returns the next opening to the clamped default without changing native sessions, managed services, terminal selection, or list-width preferences. Terminal-only context shows a compact title rather than a redundant tablist. Explicit View Logs context exposes Terminal and Service Logs tabs with shared maximize/restore and collapse actions.

Service Logs reuses the read-only live viewer, including search, source filter, pause/resume, copy, Clear View, wrapping, timestamps, auto-scroll, connection state, replay gaps, and execution replacement. A resizable desktop service list displays actual queried runtime status and clearly names its project; narrow layouts use a selector. Only the selected service owns an SSE subscription. Service output, the service list, terminal output, and terminal sessions retain independent scroll boundaries.

Desktop terminal sessions use a compact, independently resizable list on the right. The active row has a clear semantic selection state, long names truncate with their full value available to assistive technology, and rename/terminate controls remain distinct from panel hiding. Narrow layouts replace the list with an accessible toolbar selector so terminal output retains usable width. Terminal output and session rows own their own scrolling; neither may create document scrolling.

## Typography and density

- Use the sans family for navigation, labels, body copy, controls, and headings.
- Use the mono family for commands, paths, ports, PIDs, terminal content, and log output where alignment benefits comprehension.
- Prefer concise headings and compact control heights already established by the generated button variants.
- Preserve readable line height in logs and terminal surfaces; compact does not mean cramped.
- Use tabular numerals for rapidly changing ports, PIDs, durations, and counts when supported.

## Components

Use shadcn primitives with Radix behavior for buttons, dialogs, dropdowns, tabs, tooltips, forms, alerts, and other interaction patterns. Add components through the existing shadcn configuration and review generated diffs before retaining them.

Lucide React is the exclusive icon source. Icons must be imported by name, sized consistently, and accompanied by visible text or an accessible name. Do not use emoji or a second icon library as interface icons.

Shared product patterns include:

- `PageHeader` for a title, concise description, and actions.
- `StatusBadge` for semantic state plus readable label.
- `EmptyState` for a short explanation and one primary next action.
- `DisconnectedState` for lost daemon connectivity and recovery guidance.
- `LoadingState` and skeletons that reflect actual layout without indefinite motion.
- Flat service rows for configuration and lifecycle controls.
- `KillPortDialog` with ownership lookup, risk summary, and explicit confirmation.

Multi-field project create and edit workflows use the shared shell-scoped management dialog and the same feature form. Project dialogs use a content-appropriate `sm:max-w-xl`, remain within `calc(100dvh - 2rem)`, and scroll internally when necessary. Outside-click dismissal is disabled; untouched forms close through Escape, Cancel, or the close button, while dirty forms require discard confirmation. Complex service configuration retains its wider existing dialog. Service environment variables use the shared viewport-safe dialog; filters, lifecycle controls, and Settings preferences remain inline.

The Environment Variables dialog keeps the Development and Testing tabs and uses one compact, Postman-inspired table with Variable, Value, and Actions columns. One perimeter and single row and column dividers define the cells. Borderless monospaced inputs show a semantic background and inset outline on keyboard focus. Locked cells use a muted surface. Ghost icon controls appear in reveal/hide, lock/unlock, remove, and copy order. The final row centers the ghost Add variable button across all columns and focuses the new name cell on activation. The dialog body scrolls vertically with the footer in view. The table owns horizontal scrolling if available width falls below its 248 px minimum.

Avoid abstracting a component before a real repeated pattern exists. Keep shadcn primitives in `components/ui/` and product compositions in domain or shared directories.

## Status language

Runtime status must never rely on color alone. Use a label and, where helpful, a Lucide icon:

- Running: positive/active treatment.
- Starting or stopping: pending treatment with restrained motion.
- Stopped: neutral treatment.
- Failed or conflict: destructive treatment with actionable detail.
- Unknown or disconnected: muted/warning treatment that identifies stale state.

Reserve destructive styling for destructive actions and actual failure, not ordinary stop controls or inactive state.

## Interaction and motion

- All controls are keyboard reachable with visible focus rings.
- Icon-only controls have tooltips where useful and always have accessible names.
- The application shell owns one Radix tooltip provider. Tooltips use a 500 ms initial hover delay and a 300 ms adjacent-control skip delay. Leaving the trigger dismisses non-interactive tooltip content.
- Pointer activation dismisses the tooltip and requires a real pointer leave and fresh entry before hover can open it again. Focus restoration after a pointer-driven menu, dialog, or panel interaction does not open a tooltip merely because focus returned to its trigger.
- Keyboard focus that matches `:focus-visible` may open a tooltip immediately. Enter, Space, Escape, focus rings, accessible descriptions, and Radix overlay focus restoration remain intact.
- Dialogs trap focus, restore focus to their trigger, and expose title/description semantics.
- Announce important asynchronous state changes through appropriate live regions without flooding screen readers with logs.
- Respect `prefers-reduced-motion`. Motion should explain state change, not decorate idle surfaces.
- Destructive process termination requires confirmation containing the resolved port, PID/process when known, and expected impact.

## Responsive behavior

- The primary rail remains accessible at narrow widths; contextual project navigation moves into a Dialog drawer below 1024 px.
- Project and service grids become single-column lists at narrow widths.
- Dense tables provide responsive alternatives or deliberate horizontal scrolling with preserved context.
- Dialogs fit within the viewport and long paths/commands wrap or scroll safely.
- Terminal and log controls remain usable with touch and keyboard, while desktop density remains the priority.

## Content guidelines

Use specific verbs: Register project, Start service, Restart, Stop, Kill process, Open terminal. Distinguish removing a registration from deleting files. Error messages state what failed, preserve technical detail where useful, and offer a next step. Paths, commands, ports, and process identifiers use monospaced presentation and must be copyable.

## Review checklist

- Uses existing semantic tokens in light and dark themes.
- Uses only Lucide icons and includes accessible names.
- Works by keyboard with visible focus and correct dialog behavior.
- Communicates status without color alone.
- Fits compact desktop and narrow layouts.
- Keeps navigation compact and avoids unnecessary decoration.
- Preserves generated shadcn configuration, tokens, and fonts unless the change is explicitly justified.
