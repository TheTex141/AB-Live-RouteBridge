# AB LIVE RouteBridge

> 🌐 **ablive.tech/software/routebridge** · [Product page](https://ablive.tech/software/routebridge/) · part of [AB LIVE Software](https://ablive.tech/software/) by [Alex Bloch](https://ablive.tech/)

This app reads your master document's **Video I/O** tab exactly as you've laid it out. It then pushes labels and routing to Blackmagic **Videohubs** and **ATEMs**, on macOS and Windows.

## Using it
1. Paste the Google Sheet link and press **Load**. The sheet must be shared as *Anyone with the link → Viewer*. You can also **Open file…** to load an .xlsx or .csv export.
2. Every `[ AREA | Device ]` block in the tab is detected.
   - Videohub and ATEM blocks appear as device cards, with their IPs filled in from the **Equipment** tab.
   - Other blocks (Multiview, CG, PCs) are listed under **Other blocks**. You can switch any of them to Videohub or ATEM.
3. Press **Connect**. The preview shows what the device has now next to what the sheet says, and marks the rows that will change.
4. Press **Send to …** for one device, or **TAKE ALL CONNECTED** for all of them. A confirmation box comes up first, and only the changes are sent.
5. Press **↻ Update** (Ctrl/Cmd+R), or turn on **Auto**, to pull your latest edits. Updating only refreshes the preview; nothing goes to a device until you send.

## How your sheet is read
RouteBridge looks through every tab for tables of inputs and outputs. It finds them by their header row: a **port column** (`#`, `In`, `Out`, `Port`, `Destination`…) plus a **name column** (`Label`, `Name`, `Source`, `Route`…). It understands these layouts:

| Layout | Example |
|---|---|
| Master doc (BT / AB LIVE) | `[ AREA \| Device ]` blocks, inputs on the left and outputs on the right of one header row |
| Separate tabs | an **Inputs** tab and an **Outputs** tab, or **VH1 Inputs** / **VH1 Outputs** pairs |
| Router table | `Destination \| Destination Name \| Source # \| Source Name`, with a **Sources** tab for input names |
| Side-by-side tables | an `INPUTS` and an `OUTPUTS` title over two tables, grouped by rows like `VIDEOHUB 1` |
| Flat list | `Device \| Type \| Port \| Label \| Short Label \| Source` |

- **Routes** can name an input (`Cam 1`) or give its number (`5`, `IN 5`, or a `Source #` column).
- **ATEM short names** are taken from a `Short` / `Short Name` column if there is one; otherwise they're made automatically.
- **Devices** come from `[ AREA | Device ]` tags, a `Device` column, group title rows, or the tab name. Ones that look like an ATEM or a Videohub are set up automatically; anything else is listed under *Other blocks*.
- The **Layout** picker chooses which set of devices you're working on. A layout can span tabs, for example "Inputs + Outputs".
- **Status columns** (Done / Connected / N/C), notes and formats are ignored. `[ BLOCKED ]`, `x` and `-` count as empty labels.

### If something's read wrong
Click **How the sheet was read**. Every table RouteBridge found is listed with what it thinks each column means. You can:
- change any column's meaning (port, label, short name, routed source by name or number, device…)
- switch a table between **Inputs**, **Outputs**, or **Both** (where a Type column says which)
- give a table a **device name**. Tables on different tabs with the same name are joined into one device.
- **Ignore** a table

Changes apply straight away and are saved for that spreadsheet. **Reset all to automatic** undoes them.

## Updates
RouteBridge updates itself. It checks GitHub Releases when it starts and every 4 hours, downloads a new version in the background, checks the file is intact, and installs it **when you close the app**, or straight away with **Restart now**. It never restarts on its own. Turn this off with **Update automatically** under **Updates** in the sidebar, or press **Check for updates** at any time.
- **Mac:** it replaces the app in its folder (it must be in Applications or another folder you can write to). Because the app downloads the file itself, there's no "Open Anyway" step. macOS may ask once to allow local network access again.
- **Windows installer:** it installs silently.
- **Windows portable:** it replaces the .exe.

## Reset labels
**Reset** (on the Videohub card) or **Reset labels** (above its tables) sets every input and/or output label to just its number, e.g. `01 |` … `40 |`. It uses the label format below and doesn't change routing.

## Label format
The default for Videohub labels is `{NN} | {label}`, which gives `01 | ATEM MVW 1`. ATEM names default to just `{label}`, because they're limited to 20 characters. You can change both under **Label format**:

| Token | Gives |
|---|---|
| `{N}` | 1 |
| `{NN}` | 01 |
| `{NNN}` | 001 |
| `{label}` | the text from the sheet |

## Building
```
npm install
npm start          # dev
npm test           # parser + mock Videohub (pass a master-doc export path to test your own)
npm run dist:mac   # universal .dmg on a Mac
npm run dist:win   # installer + portable .exe on Windows
```
**Downloads:** the latest installers are on the [Releases page](https://github.com/TheTex141/AB-Live-RouteBridge/releases/latest). Every push to `main` builds both platforms, and when the version in `package.json` goes up, a new release is published automatically.

| Platform | File | Runs on |
|---|---|---|
| macOS | `…-mac-universal.dmg` | Every Mac: Apple Silicon (native) and Intel |
| Windows | `…-win-x64.exe` (installer) or `…-win-portable.exe` | Windows 10/11, 64-bit |

Until the builds are signed (see [SIGNING.md](SIGNING.md)), you'll get a warning the first time:
- **Chrome "dangerous file":** open Downloads, click the file and choose **Keep**.
- **Mac "could not verify… free of malware":** open the app once and click **Done**, then go to System Settings → Privacy & Security → **Open Anyway**. Or run `xattr -cr "/Applications/AB LIVE RouteBridge.app"` in Terminal.
- **Windows SmartScreen:** click **More info → Run anyway**.

ATEM control uses [`atem-connection`](https://github.com/nrkno/sofie-atem-connection). Videohub control uses Blackmagic's TCP protocol on port 9990.
