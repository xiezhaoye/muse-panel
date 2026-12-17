# Muse Panel

[简体中文](README.md) · **English**

**Use several Muse accounts side by side in one window.**

Muse Panel is a macOS desktop app. It puts multiple [muse.ai](https://muse.ai) accounts next to each other in a single window, one column per account, each with its own separate login, and lets you organize the accounts into groups.

**[Download for macOS](https://musepanel.xiezhaoye.site)** · **[GitHub Releases](https://github.com/xiezhaoye/muse-panel/releases/latest)** · **[Report an issue](https://github.com/xiezhaoye/muse-panel/issues)**

![Muse Panel screenshot](docs/screenshot.jpg)

> Muse Panel is an independent third-party tool. It is not affiliated with, endorsed by, or sponsored by Meta or Muse.

---

## Features

### Manage multiple accounts in one panel

- **Accounts side by side**: one column per account, all visible and usable at once. Columns share the width evenly and scroll horizontally when they don't fit.
- **Separate logins**: each account has its own cookies and storage. Sign in once by hand and you stay signed in across app and Mac restarts.
- **Tell accounts apart at a glance**: the account name is centered in the column header. Click ✎ to rename it; renamed accounts are shown in a larger font.
- **Quota at a glance**: the header shows a progress bar for the weekly quota (percent used and reset date) and the remaining non-expiring quota. It refreshes on a timer, or on demand.
- **Column menu**: the ⚙ menu in each header reloads the page, puts the account to sleep to free memory, or removes it from the panel.
- **Drag to reorder**: drag the handle on the left of a column header to change the order.

### Group and edit groups easily

- **Group sidebar** on the left: click a group to switch to it; each group holds a set of accounts.
- **Create, rename, delete**: click **+ New group** to create one. **Right-click** a group to rename or delete it. Deleting asks for confirmation, and the group's accounts are moved to the first group, not deleted.
- **Drag to reorder**: drag groups up and down to reorder them. Drop an account's column header onto a group to move the account there.
- **Color bars**: each group has a fixed color bar on its left so groups are easy to tell apart.
- **Resizable and collapsible**: drag the sidebar's right edge to resize it. The icon at the bottom left collapses the sidebar into a thin strip; click anywhere on the strip to expand it.

### Lightweight chat (fixed mode)

- **No account webviews**: each column talks to Muse's private gateway directly from the main process (Noise/HTTP-over-Noise), with no account webview created. Memory use is much lower (measured on M4: 4 lightweight columns ~218 MiB vs ~1311 MiB for 4 real web pages).
- **Login**: adding an account opens its own dedicated login window; once signed in it closes automatically, reconnects the column, and stores state in that account's persistent partition. A "Sign in to Muse" entry only appears when the account is signed out or expired; connection failures show a readable reason with a **Load** retry.
- **Messaging**: history load, live subscription, streaming replies, stop generation, message copy/quote, drafts persisted per account and session in renderer localStorage (never written to config.json). Unknown delivery states are never auto-resent; you can verify against history manually.
- **Attachments**: up to 5 files, 25MB each, 50MB total. Attachments ≤8MB are sent inline (image/file base64); larger files are chunk-uploaded (`/fs/write`) and sent as `file_ref`. Failures before submission keep your input and never auto-resend.
- **Generated files**: inline preview and download for images, Markdown and file cards (click an image to zoom, copy/download Markdown, save files through the system dialog). Reads are restricted to the `workspace/` subtree and size limits are enforced in the main process.
- **Cards and interactions**: common presentation/widget options, title/subtitle, external links and link lists are parsed (links are validated as http/https in the main process before opening); complex native interactive cards (experience/widget_element, etc.) show a summary with an "Open official page" entry. Pending approvals show an "Open official page" button that opens a separate official window for manual handling; approvals are never automated.
- **Multiple sessions / side chats**: switch between the main chat and side chats from the column header, see unread counts and create new side chats; side chats can also be renamed, pinned/unpinned, archived/restored and deleted. Messages are read and sent per session; switching is blocked while work is in flight or attachments are pending.
- **First-time identity confirmation**: the first connection shows the panel alias, Muse identity name (`result.name` from `/identity`) and conversation; sending is allowed only after you confirm (`viewer_id` is shown on hover only). Later identity changes block sending and isolate old data until verified.
- **Unread/read state**: `chat.mark_seen` is called while visible and `chat.unread_count` is read on sync; group alerts prefer the server unread count.
- **Quota**: weekly quota bar and non-expiring quota in the header; scheduled refresh runs one offscreen window at a time in the main process and closes it immediately after reading.
- **Streamlined UI**: lightweight chat only — no web chat mode, memory mode, or pin-page controls. Settings keep quota refresh interval, per-process memory/CPU and read-only reset date. The column ⚙ menu renames, sleeps (disconnects and frees resources, reconnects automatically) or removes an account. Cross-group search is available at the top of the sidebar.

### Work / sleep and limitations

- Work means connected and exchanging messages; sleep disconnects the lightweight connection and frees resources, and switching back reconnect automatically syncs history.
- Unavailable or expired accounts show a clear reason in the column; the app never silently falls back to full web pages.
- Settings → General → Lightweight channel offers **Lightweight** (default) or **Simulated drill** (offline, never sends real messages, clearly marked as simulated data); Off shows an explicit unavailable state.
- **Known limitations**: the lightweight protocol is reverse-engineered and unsupported by the site, so it may break after site updates. A confidential/RV challenge is reported explicitly and auto-retry stops. Complex presentation/widget interaction protocols (maps, shopping, calendars, etc.) are only partially supported. Creating side chats (`/session/start`), marking seen (`chat.mark_seen`) and >8MB uploads (`/fs/write`) are covered by mock gateway tests only and have not been write-verified with a real account. Device push and complex native artifact interactions are not implemented.

## Download and install

Download the latest `.dmg` from the [download page](https://musepanel.xiezhaoye.site) or [GitHub Releases](https://github.com/xiezhaoye/muse-panel/releases/latest). Only Apple silicon Macs (M1 and later) are supported for now.

The app is not notarized by Apple, so macOS blocks the **first** launch. After dragging Muse Panel into Applications, **right-click → Open** in Finder and confirm, or go to **System Settings → Privacy & Security** and click **Open Anyway** next to Muse Panel. You can also run:

```bash
xattr -dr com.apple.quarantine "/Applications/Muse Panel.app"
```

## Getting started

1. Click the round gray **+** button below **New group** to add an account; a dedicated login window opens and the column connects to lightweight chat after sign-in.
2. On first connection, check the identity ID shown at the top of the column and click **Confirm binding**.
3. Click ✎ in the column header to rename the account; create groups as needed and drag accounts into them.

## Data and privacy

- All settings, including groups and account names and order, are stored locally in `~/Library/Application Support/Muse Panel/config.json`.
- Sign-in sessions are stored in `Partitions/` in the same folder. They stay on your Mac and never go through any third-party server.
- Gateway chat stores `lightweight-identities.json` (confirmed account identity baseline/name, 0600) and `lightweight-devices.json` (`node_id`, 0600) locally; drafts live in renderer localStorage. Logs contain only redacted identifiers, timings, event types and error codes — never message bodies or credentials.
- The app collects no usage data.

## Build from source

```bash
npm install
npm run dev        # development mode
npm run dist       # build and package the dmg (into dist/)
```

Built with Electron, React and TypeScript (electron-vite). Tests: `node --test tests/*.test.mjs` (94 unit/mock-gateway tests) and Electron regressions `node_modules/.bin/electron tests/{instance-lock,login-window,chat,pages,p1,p2,p3,p3-unconnected}.cjs`.

## License

[MIT](LICENSE)
