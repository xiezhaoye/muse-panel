# Muse Panel

[简体中文](README.md) · **English**

**Use several Muse accounts side by side in one window.**

Muse Panel 1.0.0 is a native macOS app (SwiftUI + AppKit + WebKit) that puts multiple [muse.ai](https://muse.ai) accounts next to each other in a single window: one column per account with separate sign-ins, groups, lightweight chat + official web mode, quotas, approvals, attachments and quotes.

**[Download for macOS](https://musepanel.xiezhaoye.site)** · **[GitHub Releases](https://github.com/xiezhaoye/muse-panel/releases/latest)** · **[Report an issue](https://github.com/xiezhaoye/muse-panel/issues)**

> Muse Panel is an independent third-party tool, not affiliated with, endorsed by, or sponsored by Meta or Muse.

---

## What's new in 1.0.0 — native rewrite replacing Electron

- **Native app**: rewritten in SwiftUI + AppKit + WebKit; installer shrinks from ~113MB to ~3MB with faster launch and group switching.
- **Lightweight chat + official web mode**: lightweight columns talk to the gateway without loading pages; switch any column to the official page for login, verification, approvals or complex pages. Web views are released/rebuilt on mode switches.
- **Accounts & groups**: side-by-side columns, sidebar groups (create/rename/drag/resize/collapse), rename/remark/width/work/sleep/delete, plus Settings → Actions with all-work / all-sleep.
- **Chat**: drag/paste files and images as attachments (image thumbnails, file cards, wrapping layouts), quote replies as floating scrollable cards, Enter to send / Shift+Enter for newline with wheel scrolling, HTML cards/links open in the default browser, Markdown headings/lists/quotes/tables/code blocks.
- **Quotas**: extra quota short text beside the account name (e.g. `310亿`); one row above the bar shows remaining / reset time + refresh / used; bar colored by remaining ratio (≥50% green, 30–50% orange, 10–30% red, <10% deep red).
- **Approvals & actions**: Settings → Actions includes auto-approve (off by default; prefers "Always allow this site", falls back to "Allow once"), switch all Web columns to lightweight, all work and all sleep.
- **Performance**: three-tier cache (current group active / last 4 groups keep UI / other verified accounts keep connection + recent messages), progressive prewarm (no prewarm for sleeping accounts, never auto-wakes remote VMs), scroll deduplication, 600ms debounced draft persistence, independent web-view recycling; cached group switching target < 100ms.
- **Old Electron release frozen**: the previous Electron version remains archived (last release v0.3.7) and is no longer updated; 1.0.0 onward is the native app.

## Data & privacy

- Settings and account list live in `~/Library/Application Support/Muse Panel Native`; each account has its own persistent WebKit partition for login state.
- Does not read old Electron data/cookies, does not export credentials, and collects no usage data.
- Bridge login sync is optional (requires a bridge alias and SSH + token).

## Download and install

Download the latest `.dmg` from the [download page](https://musepanel.xiezhaoye.site) or [GitHub Releases](https://github.com/xiezhaoye/muse-panel/releases/latest). Apple silicon Macs (M1 and later), macOS 14+.

Not notarized: after dragging Muse Panel into Applications, right-click → Open in Finder, or use System Settings → Privacy & Security → Open Anyway. Or run:

```bash
xattr -dr com.apple.quarantine "/Applications/Muse Panel.app"
```

## License

[MIT](LICENSE)
