<p align="center">
  <img src="icons/icon-128.png" alt="Alias-Pal logo" width="128" height="128">
</p>

<h1 align="center">Alias-Pal</h1>

<p align="center">
  Unique email aliases and disposable inboxes for every site.<br>
  Click <b>@</b> to fill sign-up and login forms, with generated passwords saved in an encrypted vault on your device.<br>
  No account, no tracking.
</p>

---

## Table of contents

- [Features](#features)
- [Installation](#installation-chrome--chromium-browsers)
- [Usage](#usage)
- [Updating](#updating)
- [Troubleshooting](#troubleshooting)
- [Known issues](#known-issues)
- [Project structure](#project-structure)
- [Privacy](#privacy)

## Features

- **Email aliases:** a unique address for every site you sign up on, so one leak never exposes your real email
- **Disposable inboxes:** temporary mailboxes for one-off sign-ups and verification emails
- **One-click form fill:** click the **@** icon on a sign-up or login form to fill it in
- **Password generator and vault:** generated passwords are saved in an encrypted vault stored only on your device
- **No account, no tracking:** nothing to register for and nothing sent to us

## Installation (Chrome / Chromium browsers)

Alias-Pal is installed manually as an unpacked extension. It works in Chrome, Edge, Brave, and other Chromium-based browsers.

### 1. Download the code

1. Open the repository page: https://github.com/BabluExtensionMaker/Alias-Pal
2. Click the green **Code** button.
3. Click **Download ZIP**.
4. Wait for `Alias-Pal-main.zip` to finish downloading.

### 2. Unzip the file

- **Windows:** right-click the ZIP file → **Extract All…** → **Extract**
- **macOS:** double-click the ZIP file
- **Linux:** right-click → **Extract Here**, or run `unzip Alias-Pal-main.zip`

You will get a folder named `Alias-Pal-main`. Open it and check that `manifest.json` is directly inside.

> **Keep this folder somewhere permanent** (for example, your Documents folder). The browser loads the extension from it, so if you move or delete it, the extension stops working.

### 3. Load it as a developer extension

1. Open your browser and go to the extensions page:
   - Chrome: `chrome://extensions`
   - Edge: `edge://extensions`
   - Brave: `brave://extensions`
2. Turn on **Developer mode** using the toggle in the top-right corner.
3. Click **Load unpacked**.
4. Select the `Alias-Pal-main` folder (the one that contains `manifest.json`) and click **Select Folder**.
5. Alias-Pal now appears in your extensions list.

### 4. Pin it (recommended)

Click the puzzle-piece icon in the toolbar, then click the pin next to **Alias-Pal** so it is always one click away.

## Usage

1. Open any sign-up or login page.
2. Click the **@** icon in the email field to fill in an alias.
3. Use the generated password. It is saved to your encrypted vault automatically.
4. Click the Alias-Pal toolbar icon to open the popup, where you can check your disposable inboxes and open your vault.

## Updating

1. Download the latest ZIP from GitHub and extract it.
2. Replace the contents of your existing Alias-Pal folder with the new files (keep the same folder location).
3. Go to `chrome://extensions` and click the **reload** icon on the Alias-Pal card.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| "Manifest file is missing or unreadable" | You selected the wrong folder. Select the folder that directly contains `manifest.json`, not its parent. |
| Extension disappeared after a restart | The folder was moved or deleted. Put it back and load it again. |
| "Disable developer mode extensions" popup on startup | Chrome shows this for all unpacked extensions. You can dismiss it. |
| Changes don't show up after updating | Click the reload icon on the Alias-Pal card at `chrome://extensions`. |

## Known issues

- Alias-Pal may not appear or open inside some pop-up sign-in windows (for example, "Sign in with…" pop-ups). As a workaround, use the toolbar popup to copy your alias and password and paste them in manually.

## Project structure

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension configuration |
| `background.js` | Background service worker |
| `content.js`, `forms.js`, `autorun.js` | Detect forms on pages and fill them in |
| `popup.html`, `popup.css`, `popup.js` | Toolbar popup interface |
| `tabs.js` | Popup tab navigation |
| `inbox.js`, `temp.js`, `providers.js` | Aliases and disposable inboxes |
| `vault.js`, `vault-ui.js` | Encrypted password vault |
| `shared.js` | Shared helpers |
| `privacy.html` | Privacy policy |
| `icons/` | Extension icons |

## Privacy

Everything is stored locally on your device, and there is no account and no tracking. See [privacy.html](privacy.html) for details.
