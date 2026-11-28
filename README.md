# Auto Roller

An Obsidian plugin that rolls every random table on a note at once. Tag a note with `autoroll` and a **Roll tables** button appears. One click rolls each table in the order it appears on the page and opens a popup with the results, ready to copy.

Made by Patriek Jeuriens.

## Usage

1. Add the `autoroll` tag to a note, in the frontmatter or inline:

   ```md
   ---
   tags:
     - autoroll
   ---
   ```

   Nested tags such as `#autoroll/encounters` work too.

2. Click **Roll tables** in the bottom-right corner of the note, or the dice icon in the note header.
3. The popup lists every table with its name, the die and number rolled, and the result.
   - Select any text to copy part of it.
   - The copy icon copies a single result; **Copy all** copies every result, one line per table.
   - The reroll icon rerolls a single table; **Reroll all** rerolls everything.

The command **Auto Roller: Roll all tables in current note** works on any note, tagged or not.

## Supported tables

The die is read from the header of the roll column:

| Header             | Rolls            |
| ------------------ | ---------------- |
| `d20`, `d20 Roll`  | 1d20             |
| `D100`             | 1d100            |
| `2d6`, `d12 + d8`  | the sum          |
| `1d6 + 2`          | with a modifier  |

Roll cells can be single numbers (`7`), ranges (`01–20`, `96-00`) or open-ended (`19+`, `3 or lower`). `00` counts as 100.

- **Split tables**: `| d20 | Item | d20 | Item |` with numbers that continue (1–10, then 11–20) is read as one table.
- **Combined columns**: `| d20 | First Word | d20 | Second Word |` with numbers that repeat (1–20 twice) rolls each column and joins the results, for example "Red Peach".
- **Nested tables**: `| d20 | Subject | d6 | Detail |`, where the d20 cell is empty on the rows that continue a subject, rolls the d20 and then the d6 within that subject.
- **Tables without a die**: a numbered first column (`1`, `2`, `3` …) is used as the die. Otherwise a random row is picked. You can turn this off.
- **Embeds**: tables in embedded notes, headings and blocks (`![[Encounters#^forest]]`) are rolled where they appear.
- Tables inside callouts and admonition blocks are found. Tables in other code blocks and `%% comments %%` are skipped.
- **Sub-tables in a result**: `Behind metal doors (d6): 1. brass; 2-3. bronze; 4. gold; 5-6. iron.` is rolled too and becomes `Behind metal doors: bronze.`, with the extra roll shown next to the main one. `(roll d6)` and `(1d6)` work as well. If the list has more options than the die (a d6 with 8 options), the list size is used.
- **Wrapped rows**: a row with an empty roll cell continues the row above, so a sub-table list on the next row is still part of its entry.
- Dice written in a result are rolled as well: `2d6 goblins` becomes `2d6 (8) goblins`.

The table name comes from the heading or bold line just above the table, otherwise from its result column.

If a roll falls outside every range in the table (a gap in the table, or a modifier), the closest row is used and the roll is marked in amber.

## Settings

| Setting                     | Default    |
| --------------------------- | ---------- |
| Tag                         | `autoroll` |
| Floating button             | on         |
| Header button               | on         |
| Roll tables without a die   | on         |
| Roll dice in results        | on         |
| Roll sub-tables in results  | on         |
| Include embedded notes      | on         |
| Table names in "Copy all"   | on         |
| Roll values in copied text  | off        |

## Installation

Copy `main.js`, `manifest.json` and `styles.css` to `<vault>/.obsidian/plugins/auto-roller/`, then enable **Auto Roller** under *Settings → Community plugins*. You can also install it with BRAT from this repository.
