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
| `1d6 + 2`, `d20 - 1` | with a modifier |
| `4d6kh3`, `4d6dl1` | keep or drop dice (`kh`, `kl`, `dh`, `dl`) |

Up to 100 dice with up to 10,000 sides can be rolled. A table with a larger die, or with numbers too large to add up exactly, is skipped and the popup says why.

Any arithmetic the roller can't work out, such as `+ STR`, `+ strength`, `* 2` or `+ [Lifestyle Modifier]`, is left out of the roll, and the popup shows a warning under the result. Descriptive text such as `d20 Roll`, `d6 – Result` (with an en dash) or a footnote mark (`1d12*`) is fine. A plain hyphen followed by text (`d6 - Result`) counts as a modifier.

If a table has a dice header but its roll column has no numbers the roller can read, a random row is picked and the popup warns about it.

Roll cells can be single numbers (`7`), ranges (`01–20`, `96-00`), open-ended (`19+`, `3 or lower`) or negative (`-1`, `-2–0`, `-3 to -1`). `00` counts as 100.

- **Split tables**: `| d20 | Item | d20 | Item |` with numbers that continue (1–10, then 11–20) is read as one table.
- **Combined columns**: `| d20 | First Word | d20 | Second Word |` with numbers that repeat (1–20 twice) rolls each column and joins the results, for example "Red Peach".
- **Nested tables**: `| d20 | Subject | d6 | Detail |`, where the first roll cell is empty on the rows that continue a subject and the second column starts again for each subject, rolls the first die and then the second within that subject. This also works when both dice are the same.
- **Tables without a die**: a numbered first column (`1`, `2`, `3` …) is used as the die. Otherwise a random row is picked. You can turn this off.
- **Embeds**: tables in embedded notes, headings and blocks (`![[Encounters#^forest]]`, `![[Loot#Dungeon#Gems]]`) are rolled where they appear. A note embedded twice is rolled twice. An embed of a heading or block that doesn't exist rolls nothing, just as Obsidian shows nothing for it. Embeds written inside inline code are ignored. At most 100 embeds are followed per roll; the popup says so if the limit is reached.
- Tables inside callouts and admonition blocks are found. Tables in other code blocks and inside `%% comments %%` (on one line or several) are skipped.
- **Sub-tables in a result**: `Behind metal doors (d6): 1. brass; 2-3. bronze; 4. gold; 5-6. iron.` is rolled too and becomes `Behind metal doors: bronze.`, with the extra roll shown next to the main one. `(roll d6)` and `(1d6)` work as well. If the list has more options than the die (a d6 with 8 options), the list size is used.
- **Wrapped rows**: a row with an empty roll cell continues the row above, so a sub-table list on the next row is still part of its entry.
- Dice written in a result are rolled as well, with the same rules as table headers: `2d6 goblins` becomes `2d6 (8) goblins`, `d12 + d8 days` becomes `d12 + d8 (13) days` and `4d6kh3` becomes `4d6kh3 (14)`.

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
