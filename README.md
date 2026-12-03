# obsidian-plugins

Personal plugins for my own Obsidian vault. No build step: each folder is the plugin as it runs.

| Plugin | What it does |
| --- | --- |
| [goal-meter](goal-meter) | Progress bars (`<meter>`) with a marker at today's position in the current week, month, quarter or year. Page settings go in a ` ```goal-meter ` block. |
| [habit-calendar](habit-calendar) | Shows habits as colored dots on a calendar from a ` ```habit ` (or ` ```habbit `) block. You can check off, add and edit habits right on the calendar. |
| [inline-icon](inline-icon) | Renders text like `::check::` or `::rocket#3b82f6::` as an inline SVG icon, with autocomplete. |

## Install

Copy the plugin folder into your vault's `.obsidian/plugins/`, then turn it on under **Settings → Community plugins**.

```bash
cp -R goal-meter habit-calendar inline-icon "<vault>/.obsidian/plugins/"
```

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
