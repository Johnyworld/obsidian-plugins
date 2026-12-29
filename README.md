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
| [k-cals](k-cals) | Food log in a ` ```k-cals ` block: each day's total calories in weekly columns, and a day view to add what you ate. Foods live in a CSV file. Works on mobile. |
| [dashboard](dashboard) | Books, films and shows, Bible reading and games on one page from a ` ```dashboard ` block: what is in progress, and what was finished in the last year or a chosen year. |
| [goal-dashboard](goal-dashboard) | Goals and their leading indicators in a ` ```goal-dashboard ` block: this month's target, this week's target line and how far you are. Works on mobile. |
| [4dx](4dx) | 4DX goals in a ` ```4dx ` block: lag measures with a chart, their WIGs, lead measures with a scoreboard, and commitments as a checklist. Works on mobile. |
| [journal](journal) | A simple bullet journal from a ` ```journal ` block: day, month and year notes on a calendar, heatmap or list. Click a day to read, add, check off and move items. Works on mobile. |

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
- Installs each plugin into a folder named after its `id`. `habit-calendar`, `csv-editor`, `dashboard`, `goal-dashboard`, `4dx` and `journal` use the ids `rotein-habit-calendar`, `rotein-csv-editor`, `rotein-dashboard`, `rotein-goal-dashboard`, `rotein-4dx` and `rotein-journal`, because the short ids are, or could be, used by unrelated plugins in the Obsidian store and an update would overwrite ours. Copies installed under the old ids are replaced, settings included.
- Turns the plugins on in `community-plugins.json`. Restart Obsidian afterwards, and make sure Restricted mode is off.

To install by hand instead, copy the plugin folders into `<vault>/.obsidian/plugins/`, naming each folder after the `id` in its `manifest.json`.

## habit-calendar block format

```habit
운동하기 #e5484d:
  2026-01: 2, 4, 10-12
  2026-02: 1, 3(5km 달리기\n무릎이 조금 아팠음)
독서: 2026-01-02, 2026-01-04
week-start: 일
view: heatmap
```

### Checking off and memos

Click a day's cell in any view to open a popover: checkboxes on top, memos below. With `전체` it lists every habit and shows a memo field for each checked one. With one habit picked, or in the habit-by-date view, it shows just that habit; typing a memo also checks the day. Changes are saved when the popover closes.

A memo is kept in parentheses after its day: `2026-12: 29(first line\nsecond line)`. Line breaks are written as `\n`. Spaces around each line and blank lines are removed on save, and repeated spaces become one. Unpaired parentheses are written as `\(` and `\)`, and a backslash as `\\`. Unchecking a day deletes its memo. Days with a memo have a small mark in the cell's top right corner.

### Frequent memos

A memo shorter than 10 characters that a habit has used 3 times or more shows up as a small badge above that habit's memo field, most used first. Click it to fill in the memo. If you already typed something else, it is added on a new line. Counts come from the records and aren't stored.

The `x` on a badge hides it until the memo has been used 3 more times. Only the hiding is stored, on a line under the habit, with the count at that moment. Hidden at 5 uses, a memo comes back at 8:

```
운동하기 #e5484d:
  hidden-memo: 턱걸이 20개{5}, 자전거{12}
  2026-12: 29(자전거)
```

### Habit chips

The chips under the header pick what to show, one at a time: `전체` or one habit. With one habit picked, the line below shows this month (the shown weeks or year in the heatmap), the current streak and the total. The pencil at its right edits the name, color and `숨기기`, or deletes the habit.

Drag a habit chip to change the order (on touch, press and hold first). The new order is written to the block. Habits without a set color get their current color written down, so reordering doesn't change their colors.

### Calendar and heatmap

The two icon buttons in the header switch between the calendar and a heatmap (one column per week, like GitHub's contribution graph). The choice is saved in the block as `view: heatmap`.

The heatmap starts at `최근`: as many recent weeks as fit the block's width. `<` goes back to this calendar year, then earlier years, down to the earliest year with records; `>` comes back. A year that doesn't fit scrolls sideways (no scrollbar) and opens at December.

- **전체:** each day's cell gets a darker blue the more habits were done that day. Click a cell to check habits off and write memos, like on the calendar.
- **One habit:** done days are filled with the habit's color. Click a cell to check it off or write a memo.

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

## k-cals

Put an empty block in a note. Records are written into the block.

````
```k-cals
week-start: 일
foods: resource/k-cals/foods.csv
goal: 1500-2000
protein: 60
2026-12-24: 33 1, 84 200
```
````

- **Columns:** one column per week, one row per weekday, each cell the day's total kcal (blank if nothing is recorded). Hover a cell for its date. It opens at `최근`: as many recent weeks as fit the block's width. `<` goes to this calendar year, then earlier years down to the first year with records; `>` comes back. A year that doesn't fit scrolls or drags sideways. Click a day to open it; `←` goes back.
- **Quick record:** `+ 기록` at the top right adds a food to today without leaving the columns. Click today's cell to change the amount.
- **Daily goal:** type a minimum and a maximum kcal in `목표` at the top right (`Enter` or leaving both fields saves, `Esc` cancels). Leave either side empty for no limit there; empty both to remove the goal. Past days outside the range get a light red background, past days within it light green. Today, future days and days without records stay gray. A day with a food missing from the list turns red only if it is already over the maximum, and otherwise stays gray, since its real total is unknown. Saved in the block as `goal: 1500-2000` (`goal: 2000` is a maximum only, `goal: 1500-` a minimum only).
- **Protein goal:** `단백질` next to it is the minimum protein in grams, saved as `protein: 60`. A past day short of it is red too, and a day must meet both goals to be green. The columns don't show the amount (it is in the tooltip). If a food's protein is unknown, the day is never red for lack of protein, and is green only if the known foods already reach the goal.
- The day view's total shows both in large numbers (`1,750 kcal  22 g`). Everywhere else protein comes after the kcal: `1,750kcal (단 22g)`. `(단 ?)` means the food has no protein value, and `(단 22g+)` that the total leaves such foods out.
- **Day view:** has the same goals and `+ 기록` in its header, but records to the day you are looking at. Under the totals, a small number shows what is left to the goal as `-` (the maximum for calories, or the minimum if only that is set), or `+` and the excess once it is passed. It is green while the goal is met and red above the calorie maximum. The totals themselves fill up like water toward the same goal; past it, the excess fills them again in red (calories above the maximum) or green (protein). `+ 기록` searches the food list (recently eaten foods first). Clicking a food, or moving to it with `↑` / `↓` and pressing `Enter`, adds it right away: `100` for foods measured in `g` / `ml`, `1` for the rest. Change the amount directly in the list with `‹` / `›` (by 10 for `g` / `ml`, by 1 for the rest) or by typing (`Enter` or leaving the field saves, `Esc` cancels). The small percentage is the share of calories that comes from protein (4 kcal per gram). Press `×` twice to delete. Drag the handle on the left (or focus it and press `↑` / `↓`) to reorder.
- **Narrow screens:** each record in the day view stays on one line, `name  ‹ 1 ›  300(10)  ×`, without the units and the percentage. A long name is cut with `…`.
- **Adjust one record:** in the day view, type over a record's kcal or protein to change it for that record only (`Enter` or leaving the field saves, `Esc` cancels). Empty the field, or press the `×` that appears next to an adjusted value on hover or focus, to go back to the food list's value. Changing the amount afterwards scales the adjusted value with it. It is written after the amount: `9 1 320(10)` is 320 kcal and 10 g of protein, `9 1 320` only the kcal, `9 1 (10)` only the protein.
- **One line per day,** each record as `id amount`, separated by commas. The name, unit and kcal come from the food list, so editing a food's kcal also changes past days, except for adjusted values. A record whose id is not in the list is kept but not counted.
- The older form (one record per line, `물냉면 1그릇 385kcal`) still works. The next save turns them into ids if the name, unit and kcal match the food list.
- `week-start` (default Monday), `foods` (default `resource/k-cals/foods.csv`) and `goal` / `protein` (default none) are optional. Lines the plugin can't read are kept as they are and left out of the total.

### Food list

The first `+ 기록` creates `resource/k-cals/foods.csv` with 225 common Korean foods. A file at the default location before 0.14.0, `k-cals/foods.csv`, is moved there when the plugin loads. An existing file is never replaced; only missing ids and, in files from before 0.12.0, the `단백질(g)` column are added. The new column is filled for foods whose name, amount and unit match the built-in list, and left empty for the rest. Edit it by hand (or with csv-editor), or add a food from the search window with `새로 등록`.

```csv
id,음식,분류,기준량,단위,kcal,단백질(g)
33,물냉면,면,1,그릇,385,14
84,삼겹살(생),고기,100,g,392,15
```

- `id` links records to foods, so don't change it. Leave it empty for a food you add by hand; it is filled in the next time you press `+ 기록`. Don't reuse the id of a deleted food.
- `kcal` and `단백질(g)` are for `기준량` + `단위`. Leave the protein empty if you don't know it. With the unit `g` or `ml` you enter an amount; with any other unit you enter a count.
- Values are estimates. Protein values are rough figures for a typical recipe and serving, not taken from a database. The kcal values come from the Korean Ministry of Food and Drug Safety's open data ([dishes](https://www.data.go.kr/data/15100070/standard.do), [raw ingredients](https://www.data.go.kr/data/15100065/standard.do), [processed foods](https://www.data.go.kr/data/15100066/standard.do)). Alcohol and cola come from news articles and a calorie database. The weight of one piece or serving (an apple, a slice of pizza, a dumpling) is approximate.
- `(생)` means raw weight, `(구운 것)` / `(익힌 것)` cooked weight.
- With Obsidian Sync, turn on syncing of all other file types so the CSV reaches your phone.

## dashboard block format

An empty block works. All lines are optional.

```dashboard
period: 2026
show: 독서, 게임
독서: area/book
```

- `period`: the period to open with, a year or `최근` (default, the last year up to today). The dropdown switches it without changing the block.
- `show`: which of `독서`, `영화`, `성경`, `게임` to show (default all).
- `독서: <folder>` (and the same for the others) changes the folder. Defaults: `area/book`, `area/watch`, `area/bible`, `area/game`.

It reads the notes' properties in those folders, not the `.base` files, and never writes to them.

- **진행중:** notes with `Status: In Progress`, whatever period is picked. `Ongoing` ones (games without an end) are listed separately. Bible notes have no `Status`, so the last book read is shown instead.
- **멈춤** (the tab next to 진행중): notes with `Status: Pending` (books and shows you stopped partway, games you gave up on), also whatever period is picked.
- **Period:** counts notes with `Status: Done` by `Completed`, next to the count for the previous period. Bible books count once per date in `Read Date`, with the number of chapters. The chart below shows finished items per month: click a month to list them in a popover (a bottom sheet on phones). Click a count to see only that category.
- There is no start date, so what was in progress in a past year can't be shown.
- Notes that are `Done` without a `Completed` date can't be placed in a period, so they are not counted.

## goal-dashboard

Put an empty block in a note and press `+ 목표`. Everything is saved in the block.

````
```goal-dashboard
```
````

Switch between the two views with the icons at the top right. The choice is saved in the block (`view: year`; month is the default).

- **Year view:** the goals whose period includes that year, with their period and number of indicators. A goal's period runs from the earliest start month to the latest target month of its indicators. Goals without indicators are listed at the bottom of every year. Drag the handle on the left (or focus it and press `↑` / `↓`) to reorder. There is one order for all years: only the goal you drag moves, right next to the goal you drop it by, so the other goals keep their order in every year.
- **Month view:** the indicators for that month, in the order of their goals, each with its group and goal name (click it to open the goal). `+ 선행지표` adds one starting in the month shown, with a goal you pick. A number indicator is a meter that looks like goal-meter's: the month's start and target at its ends, the current value in the middle, and in the current month a blue line with the target for the end of this week, faint at the right. Click the left or right third of the bar to change the current value by one step (arrows show on hover), or click the middle and type. Bar colors and the line follow goal-meter's monthly period with weekly pace.
- **Goal page:** click a goal's name. Lists its indicators; `⌃` / `⌄` change their order. Deleting a goal deletes its indicators and memo too.
- **Goal memo:** the field at the top of the goal page, shown only there. It grows with the text and saves when you leave it (`Esc` also leaves). Spaces around each line and blank lines are removed on save, and repeated spaces become one. Clear it to delete the memo.
- **Indicator page:** click an indicator. The type can only be chosen when creating it. Picking a start month sets the target month to the same month.
- **Number type:** start and target values are spread over the months by a curve: linear, ease-in or ease-out with a steepness (1-10, 1 is linear). Whole-number goals get whole-number targets.
- **Arrow step (`화살표 단위`):** how much `‹` / `›` and the arrow keys change the current value in the month view, for example `0.1`. Left empty, it is 1, or the last decimal place in use. Values you type are not rounded to it.
- **To-do type:** done or not done. With sub-tasks, it is done when all of them are. Checking one in the month view records the month you are looking at as its completion month. It shows unchecked in earlier months and is hidden in later ones; checking it in an earlier month moves the completion month there.
- Current values and checks are only changed in the month view, not on the indicator page.
- **Groups:** indicators of one goal with the same group are done one after another within each month, in the goal page's order. With 22 and 25 chapters, halfway through the month the first is at 22 and the second at 2, instead of 11 and 13.
- **New targets from what you did:** a month starts at the value recorded for the month before, and the months left are recalculated from there to the target, using the remaining part of the curve. If you kept to the plan, nothing changes. A past month keeps the target it had then. Once the target value is reached, later months count as 100%.
- **Chart (indicator page, two months or longer):** the original targets (dashed), the records up to last month, and the new targets from this month on, with the numbers in a table below.
- **Current value by month:** each month keeps its own value. A month without one shows the latest earlier value, or the start value. A month can't go below the month before it (the start value for the first month). Raising a past month above later ones raises those too, over as many months as needed, and a notice says which. Clear the field to remove a month's value. A value in a future month is also removed once it is the same as the one before it. For goals that go down (80 to 70) both rules are reversed.

### Format

```goal-dashboard
week-start: 월
1, 🇯🇵 JLPT N3 합격 - 모의고사, 1, 7월 시험 접수하기\n문법 위주로 복습
1, 듀오링고 일본어, 85, 2027-01, 2027-12, 0, 1(2), 1, 0, {2027-01: 12, 2027-02: 20}
1, 블로그, , 2027-01, 2027-12, 1, {블로그 쓰기, 2027-03}, {강의 듣기}
```

- Goal: `id, name, order, memo`. The memo is optional; its line breaks are written as `\n` and a backslash as `\\`. Goals without an order come last. A four-digit number there is read as the year written before 0.4.0 and ignored.
- Number indicator: `goal id, name, target, start month, target month, 0, curve(steepness), group, start value, {month: current value, ...}, arrow step`. Curves: `0` linear, `1` ease-out, `2` ease-in. Everything after the type is optional. Only the months whose value you changed are listed. A single number, as written before 0.2.0, is read as the value of the current month (or the nearest month of the period) and rewritten on the next save.
- To-do indicator: `goal id, name, (empty), start month, target month, 1, completion month, {task, completion month}, ...`. Completion months are left out until done. In the form before 0.7.0 (`{task, 1, 2027-03-09}`), a done task gets the month of its due date (this month at the latest), and due dates are dropped on the next save.
- Put names and memos containing a comma or braces in double quotes.
- `week-start` (default Monday) and `view` (default `month`) are optional. Lines the plugin can't read are kept as they are, and the year and month views show how many there are.

## 4dx

Put an empty block in a note and press `+ 후행지표`. Everything is saved in the block.

````
```4dx
```
````

- **First view:** a card for each lag measure. Click one to open it.
- **Lag measure page:** a memo, a chart of the records with the targets as dashed lines, and the WIGs (`가중목`) as an accordion. Open a WIG to see its lead measure cards. `기록하기`, or a point on the chart, opens the records to add, change or delete them.
- **WIG types:** `개선` (from one value to another) and `증감` (up or down by an amount or `%` from the value on the start date) are met once a record in the period reaches the target. `유지` (at or above / at or below a value for a number of days, in a row or in total) counts a day without a record as the value before it, and fails early once the days left are not enough.
- **Lead measure card:** a square per cycle, or a bar without a cycle, a field to record a value for a date, and the commitments (`책무공약`) as a checklist. All of these save right on the card. The lead measure is met when every cycle is.
- **Lead measure sentence:** write it yourself and put `{시작일}`, `{종료일}`, `{목표수치}` and `{반복주기}` where the values should go. The buttons under the field insert them at the cursor.
- **Status:** `진행중` (in progress), `달성` (met before the end date), `성공` (met, period over), `실패` (missed).
- Deleting something also deletes everything under it. Lag measures and WIGs can be archived (`보관`) instead.

### Format

```4dx
후행 1, 블로그 월 방문자, 명, {2026-11-29: 1240, 2026-12-27: 1510}, , 검색 유입이 가장 큼
가중목 1, 1, 개선, 2026-11-29, 2027-02-27, 2000, 1240
가중목 2, 1, 증감, 2026-11-29, 2026-12-24, 10%, 증가
가중목 3, 1, 유지, 2026-11-29, 2027-01-18, 1000, 연속 30 이상, 보관
선행 1, 1, "{종료일}까지 {반복주기}마다 글을 {목표수치} 쓴다", 2026-11-29, 2027-02-27, 2, 건, 1w, 합계, {2026-12-29: 2}
공약 1, 1, 1, 글감 10개 모으기
```

One line per item. The first number is its own id, the second (except on `후행`) the id of the item above it. Ids are counted separately for each kind.

- Lag measure: `후행 id, name, unit, {date: value, ...}, 보관, memo`.
- WIG: `가중목 id, lag measure id, type, start date, end date, target, condition, 보관, memo`. The condition is the start value for `개선`, `연속` (in a row) or `누적` (in total) with the days and `이상` / `이하` for `유지`, and `증가` / `감소` for `증감`.
- Lead measure: `선행 id, WIG id, sentence, start date, end date, target, unit, cycle, method, {date: value, ...}, memo`. The cycle is a number with `d`, `w` or `m`, or empty for the whole period. The method for the records in a cycle is `합계` (sum), `평균` (average), `최대` (highest) or `최소` (lowest).
- Commitment: `공약 id, lead measure id, 1 (done) or 0, text`.
- Put text containing a comma or braces in double quotes. Line breaks in memos are written as `\n` and a backslash as `\\`.
- The plugin writes a `#` line above each kind that lists its fields. Lines it can't read, or whose parent is missing, are kept as they are.

## journal

A simple bullet journal. Add an empty ` ```journal ` block to any note. It reads and writes the notes `2026.md`, `2026-12.md` and `2026-12-01.md` in `area/diary`. Missing notes are created when you first add something.

```journal
folder: area/diary
week-start: 일
view: heatmap
```

All settings are optional. The defaults are `area/diary`, Monday and `calendar` (or `heatmap`, `list`, `day`); the header buttons save `view`.

### Format

```
- memo
- [ ] to do
- [x] done
- [ ] ~~cancelled~~
- [ ] → ~~moved to another day, month or year~~
- [ ] ← ~~sent up to the month or year~~
- [ ] tagged to do #health #book/review
```

Tags are the `#tag`s at the very end of an item. A `#tag` in the middle is plain text, and so is a number like `#12`.

### Calendar, heatmap, list and day

- **Calendar:** each day shows a dot per item: blue ring to do, green done, gray memo. Cancelled and moved items aren't counted. Click the month in the header to jump to any other month.
- **Heatmap:** opens at `최근`, as many recent weeks as fit the block's width. `<` goes to this calendar year and earlier ones, `>` to next year and later ones. A year that doesn't fit scrolls sideways; you can drag it with the mouse. The more a day has (to-dos, done and memos together), the darker the blue. A day with none of these is gray: the more to-dos its month and year have, plus its own cancelled and moved ones, the darker. Both colors have five shades, relative to the busiest day shown: blue always gives that day the darkest shade, gray starts from the lightest when there are fewer than five.
- **List:** one year at a time, everything the day popover would show, oldest at the top and newest at the bottom. The year's own note comes first and each month's note before its days. It opens at today (a past year at its end), grows up to a maximum height and then scrolls. Items work as in the day popover below. Today always has a field for adding; on the other notes the `+` button opens and closes one. Text you haven't saved is saved when you leave the list, and an edit is saved when you click elsewhere.
- **Day:** one day at a time, opening at today. `<` and `>` move by a day; click the date to pick another one, and the month in that picker to jump further. Below the day come its month and its year, as in the popover; the totals in the header count only the day. Items work as in the list, and there is always a field for adding.
- **Search:** the magnifier button finds to-dos and memos in every note of the folder by their text, newest day first. Several words must all match. While a tag filter is on, only items with those tags are searched. Click a result to open its day with the item selected; in the list and the day view it is selected in place.
- **Tag filter:** the button left of the view buttons. Pick one or more tags to count only items with at least one of them. The day popover then shows only those items; `다른 항목 n개 보기` shows the rest. The list and the day view show only matching items, but you can still add new ones. With one tag picked, items you add in the list or the popover get that tag. With several they don't, but stay visible until you change the filter. Changing the filter scrolls the list back to where it opens. The filter isn't saved in the note and resets when Obsidian restarts.

### Day popover

Click a day to see that day, its month and its year, in that order.

- **Checkbox:** switches between to do and done.
- **Click an item** for what you can do with it. To-dos of a day can go to the month, the year or another date; those of a month to a date, another month or the year; those of a year to a date, a month or another year. You can also complete, cancel, edit and delete (click twice). Deleting the last thing in a note moves the note to the trash.
- **Tags:** `태그` on an item lists every tag in the folder, most used first. Search, pick any number, or type a new name to add it (spaces become `_`). They are saved when the list closes.
- **Nested lines** are neither listed nor counted. An icon after the item shows that it has some. Click the item to read them, five lines at first and the rest with `더보기`; open the note to edit them. They stay with their item when it is reordered, moved or deleted, and are otherwise left as they are. Search finds them and opens the item they belong to.
- **Order:** drag the handle on the left of an item, or focus it and press `↑` / `↓`. An item stays in its note.
- **Moving** adds the to-do at the end of the target note and leaves the original line marked with an arrow. Undoing a moved item only restores the original line; the copy in the target note stays.
- **Adding:** type at the bottom of a section and press `Enter`; `Shift+Enter` adds several lines. The icon on its left switches between to-do and memo. Text you haven't saved yet is saved when the popover closes; `Esc` discards it.

## Shared code

Obsidian loads a single `main.js` per plugin, so code used by several plugins is copied into each of them. The originals are in `shared/`:

| File | What it is |
| --- | --- |
| `dates.js` | Date keys such as `2026-12-01` |
| `month-picker.js`, `month-picker.css` | Month picker, and the popup both pickers use. Needs `dates.js` |
| `date-picker.js`, `date-picker.css` | Date picker. Needs `dates.js` and the month picker |
| `note-block.js` | Finds a code block in a note and replaces its contents |
| `fields.js` | Reads and writes the comma-separated fields of a line |
| `taps.js` | Keeps rapid taps on iOS from focusing the note editor |
| `drag-scroll.js` | Scrolls sideways by dragging with the mouse |
| `confirm-modal.js` | Confirmation dialog |

Edit the original, then copy it into the plugins:

```bash
./sync.sh
```

`./sync.sh --check` only reports copies that differ from the original. To use a file in another plugin, add these two lines to its `main.js` (`/* ... */` in `styles.css`) and run `./sync.sh`:

```js
// ▼ shared/dates.js
// ▲ shared/dates.js
```

Don't edit between the two lines in a plugin: the next `./sync.sh` replaces it.

## Notes

- The inline-icon icons come from [Lucide](https://lucide.dev) (ISC License).
- `data.json` (each plugin's settings) is left out of the repo.

## License

MIT
