# obsidian-plugins

Personal plugins for my own Obsidian vault. No build step: each folder is the plugin as it runs.

| Plugin | What it does |
| --- | --- |
| [goal-meter](goal-meter) | Progress bars (`<meter>`) with a marker at today's position in the current week, month, quarter or year. Page settings go in a ` ```goal-meter ` block. |
| [habit-calendar](habit-calendar) | Shows habits as colored dots on a calendar from a ` ```habit ` (or ` ```habbit `) block. You can check off, add and edit habits right on the calendar. Switch to a heatmap of recent weeks or a whole year, or to a habit-by-date grid sorted by how often you did each habit, with the header buttons. |
| [inline-icon](inline-icon) | Renders text like `::check::` or `::rocket#3b82f6::` as an inline SVG icon, with autocomplete. |
| [folder-mount](folder-mount) | Mounts folders outside the vault as symlinks under `Mounts/`, so you can browse and edit them in Obsidian without making them vaults. Desktop only. |
| [csv-editor](csv-editor) | Opens `.csv` and `.tsv` files as an editable table that looks like a Bases table view. |
| [fold-toggle](fold-toggle) | One button in the note header (and a command) that folds or unfolds all headings and lists. |

## Install

Run the install script. It asks for your vault's folder path (you can drag the folder into the terminal), then installs all plugins.

```bash
./install.sh
```

You can also pass the path directly: `./install.sh "<vault path>"`.

To skip the prompt, save your vault paths in `OBSIDIAN_VAULTS`, separated by commas (`,`). The script then lists those vaults and only asks you to confirm (`[Y/n]`). Answering `n` lets you type a path instead. Add a line like this to `~/.zshrc`:

```bash
export OBSIDIAN_VAULTS="$HOME/Documents/Vault A,$HOME/Documents/Vault B"
```

Priority: path argument > `OBSIDIAN_VAULTS` > typed input.

- Pulls the latest version first (`git pull`), then overwrites `main.js`, `manifest.json` and `styles.css` in the vault.
- Keeps each plugin's settings (`data.json`).
- Replaces a symlinked plugin folder with a real copy, keeping its `data.json`. Symlinks don't sync to other devices such as an iPhone. After changing a plugin in this repo, run the script again to update your vaults.
- Installs each plugin into a folder named after its `id`. `habit-calendar` and `csv-editor` use the ids `rotein-habit-calendar` and `rotein-csv-editor`, because unrelated plugins in the Obsidian store already use the short ids and an update would overwrite ours. Copies installed under the old ids are replaced, settings included.
- Turns the plugins on in `community-plugins.json`. Restart Obsidian afterwards, and make sure Restricted mode is off.

To install by hand instead, copy the plugin folders into `<vault>/.obsidian/plugins/`, naming each folder after the `id` in its `manifest.json`.

## habit-calendar block format

```habit
운동하기 #e5484d:
  2026-01: 2, 4, 10-12
  2026-02: 1
독서: 2026-01-02, 2026-01-04
week-start: 일
view: heatmap
```

### Habit chips

The chips under the header pick what to show, one at a time: `전체` or one habit. With one habit picked, the line below shows this month (the shown weeks or year in the heatmap), the current streak and the total. The pencil at its right edits the name, color and `숨기기`, or deletes the habit.

Drag a habit chip to change the order (on touch, press and hold first). The new order is written to the block. Habits without a set color get their current color written down, so reordering doesn't change their colors.

### Calendar and heatmap

The two icon buttons in the header switch between the calendar and a heatmap (one column per week, like GitHub's contribution graph). The choice is saved in the block as `view: heatmap`.

The heatmap starts at `최근`: as many recent weeks as fit the block's width. `<` goes back to this calendar year, then earlier years, down to the earliest year with records; `>` comes back. A year that doesn't fit scrolls sideways (no scrollbar) and opens at December.

- **전체:** each day's cell gets a darker blue the more habits were done that day. Click a cell to check habits off, like on the calendar.
- **One habit:** done days are filled with the habit's color. Click a cell to toggle it.

### Hiding a habit

Tick `숨기기` in the edit dialog for a habit you no longer track. It gets ` hidden` on its line (`명상 #3b82f6 hidden:`), its records stay, and it drops out of `전체` in both views. The dashed `숨김 N` chip shows hidden habits' chips again.

## folder-mount

Keep one hub vault (for example `~/ObsidianHub`) and mount other folders into it. The original folder gets no `.obsidian` folder.

- **Panel:** click the `마운트 폴더` ribbon icon. The left-sidebar panel first lists the mounted folders as cards. Click a card to go into that folder.
- **Inside a folder:** the header shows `< folder name` on the left (click it to go back to the cards) and five buttons on the right, like the file explorer: new note, new folder, sort order, auto-reveal current file, expand/collapse all. Click a file to open it (Cmd-click for a new tab); right-click for Obsidian's usual file menu. New notes and folders are created in the original folder.
- **Remembered:** the folder you're in, which subfolders are open, the sort order and auto-reveal are saved and kept after a restart. You only switch to another mount by going back.
- **File types:** like the file explorer, files Obsidian can't open (for example `.gd`) are hidden unless "Detect all file extensions" is on in Settings → Files and links.
- **Mount:** press `+` in the panel, drag a folder from Finder onto the panel, or run `폴더 마운트…` from the command palette. A symlink is created at `Mounts/<folder name>`.
- **Hidden from the file explorer:** by default `Mounts/` doesn't show in Obsidian's own file explorer (turn off "파일 탐색기에서 숨기기" in the plugin settings to show it). The symlinks still have to live inside the vault, because Obsidian only indexes and edits files there.
- **Unmount:** right-click the mounted folder in the panel, run `마운트 해제…`, or use the plugin settings. Only the symlink is removed; the original folder stays.
- Mounts are the symlinks in `Mounts/` themselves, so they survive restarts and nothing else is stored.
- Refused: folders inside the vault, folders that contain the vault, and folders that overlap an existing mount.
- Editing, renaming or deleting a file under `Mounts/` changes the original file.

### Finder quick action (optional)

1. Open Automator → New → Quick Action. Set "Workflow receives current" to **files or folders** in **Finder**.
2. Add **Run Shell Script**, set "Pass input" to **as arguments**, and enter (with your repo path and hub vault name):
   ```bash
   OBSIDIAN_MOUNT_VAULT="ObsidianHub" "$HOME/dev/obsidian-plugins/folder-mount/finder/open-in-obsidian.sh" "$@"
   ```
3. Save it as `Obsidian에서 열기`. Right-click a folder in Finder → Quick Actions → `Obsidian에서 열기` mounts it and shows it in the panel. A `.md` file opens directly (Obsidian 1.14+).

## csv-editor

Opens `.csv` and `.tsv` files as a table. The table uses the same theme variables as the Bases table view, so it matches your theme.

- **Edit a cell:** start typing to replace the value, or double-click / press `Enter` / `F2` to edit it. `Enter` saves and moves down, `Tab` moves right, `Esc` cancels. `Option+Enter` or `Shift+Enter` adds a line break inside the cell.
- **Select:** click, drag or `Shift`+arrow keys. `Cmd`+arrow jumps to the edge, `Cmd+A` selects everything. `Delete` clears the selected cells.
- **Copy and paste:** copies and pastes tab-separated text, so blocks move to and from Google Sheets, Numbers and Excel.
- **Rows and columns:** right-click for insert, delete and sort (empty cells sort last). `새 행` under the table and `+` in the header add one at the end.
- **Header:** the heading button at the top right shows the first row as the table header. Without it, columns are labeled A, B, C. The choice is remembered per file; the default is in the plugin settings.
- **Raw text:** the code button switches to the file's raw text, for things the table can't do.
- **Find:** `Cmd+F` opens the same find bar as in notes. Matches are highlighted in the cells (case-insensitive, row by row); `Enter` / `F3` / `Cmd+G` go to the next one, with `Shift` the previous one, `Esc` closes. It follows your hotkey for `Search current file`.
- `Cmd+Z` / `Cmd+Shift+Z` undo and redo table edits.
- **Saving:** keeps the file's delimiter (`,` or `;`, tab for `.tsv`), line endings, BOM and final newline. Values are quoted only when needed, so a file that quoted every value gets rewritten with fewer quotes.
- **New file:** right-click a folder → `새 CSV 파일`, or run the command `새 CSV 파일`.
- Turn off other CSV plugins (for example the old `CSV Editor` by death_au). Only one plugin can handle `.csv` files.

## fold-toggle

Click the button at the top right of a note, or run the command `모두 접기/펼치기` (assign a hotkey, or add it to the mobile toolbar).

- At least one visible heading or list item is open → folds everything, nested ones included.
- Nothing visible is open → unfolds everything.
- Works in Live Preview, source mode and reading view. Properties are not counted.
- Follows "Fold heading" and "Fold indent" in Settings → Editor.

## Notes

- The inline-icon icons come from [Lucide](https://lucide.dev) (ISC License).
- `data.json` (each plugin's settings) is left out of the repo.

## License

MIT
