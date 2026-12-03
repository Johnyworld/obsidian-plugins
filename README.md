# obsidian-plugins

Personal plugins for my own Obsidian vault. No build step: each folder is the plugin as it runs.

| Plugin | What it does |
| --- | --- |
| [goal-meter](goal-meter) | Progress bars (`<meter>`) with a marker at today's position in the current week, month, quarter or year. Page settings go in a ` ```goal-meter ` block. |
| [habit-calendar](habit-calendar) | Shows habits as colored dots on a calendar from a ` ```habit ` (or ` ```habbit `) block. You can check off, add and edit habits right on the calendar. |
| [inline-icon](inline-icon) | Renders text like `::check::` or `::rocket#3b82f6::` as an inline SVG icon, with autocomplete. |

## Install

Run the install script. It asks for your vault's folder path (you can drag the folder into the terminal), then installs all three plugins.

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
- Skips a plugin folder that is already a symlink to this repo.
- Turns the plugins on in `community-plugins.json`. Restart Obsidian afterwards, and make sure Restricted mode is off.

To install by hand instead, copy the plugin folders into `<vault>/.obsidian/plugins/`.

## habit-calendar block format

```habit
운동하기 #e5484d:
  2026-01: 2, 4, 10-12
  2026-02: 1
독서: 2026-01-02, 2026-01-04
week-start: 일
```

## Notes

- The inline-icon icons come from [Lucide](https://lucide.dev) (ISC License).
- `data.json` (each plugin's settings) is left out of the repo.

## License

MIT
