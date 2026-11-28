# Auto Roller

An Obsidian plugin that rolls every random table on a note at once. Tag a note with `autoroll` and a **Roll tables** button appears. One click rolls each table in the order it appears on the page and opens a popup with the results, ready to copy.

Made by [Patriek Jeuriens](https://community.obsidian.md/plugins/auto-roller).

## Features

- Roll button on every note tagged `autoroll`, in the corner of the note and in the note header
- Rolls all tables on the page in reading order, including tables in embedded notes
- Results popup with selectable text, per-table copy and reroll, and **Copy all** / **Reroll all**
- Reads dice from the table header: `d20`, `2d6`, `d12 + d8`, `1d6 + 2`, `4d6kh3`
- Handles ranges such as `01–20`, `96-00`, `19+` and negative values
- Split, combined and nested tables with two dice columns
- Rolls sub-tables and dice written inside a result
- Tables inside callouts and admonition blocks
- Warnings in the popup when a table can't be rolled exactly as written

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

## Supported Tables

### Dice headers

The die is read from the header of the roll column:

| Header | Rolls |
|---|---|
| `d20`, `d20 Roll` | 1d20 |
| `D100` | 1d100 |
| `2d6`, `d12 + d8` | The sum |
| `1d6 + 2`, `d20 - 1` | With a modifier |
| `4d6kh3`, `4d6dl1` | Keep or drop dice (`kh`, `kl`, `dh`, `dl`) |

Up to 100 dice with up to 10,000 sides can be rolled. A table with a larger die, or with numbers too large to add up exactly, is skipped and the popup says why.

Any arithmetic the roller can't work out, such as `+ STR`, `+ strength`, `* 2` or `+ [Lifestyle Modifier]`, is left out of the roll, and the popup shows a warning under the result. Descriptive text such as `d20 Roll`, `d6 – Result` (with an en dash) or a footnote mark (`1d12*`) is fine. A plain hyphen followed by text (`d6 - Result`) counts as a modifier.

### Roll cells

Roll cells can be single numbers (`7`), ranges (`01–20`, `96-00`), open-ended (`19+`, `3 or lower`) or negative (`-1`, `-2–0`, `-3 to -1`). `00` counts as 100.

If a roll falls outside every range in the table (a gap in the table, or a modifier), the closest row is used and the roll is marked in amber. If a table has a dice header but its roll column has no numbers the roller can read, a random row is picked and the popup warns about it.

### Table layouts

- **Split tables**: `| d20 | Item | d20 | Item |` with numbers that continue (1–10, then 11–20) is read as one table.
- **Combined columns**: `| d20 | First Word | d20 | Second Word |` with numbers that repeat (1–20 twice) rolls each column and joins the results, for example "Red Peach".
- **Nested tables**: `| d20 | Subject | d6 | Detail |`, where the first roll cell is empty on the rows that continue a subject and the second column starts again for each subject, rolls the first die and then the second within that subject. This also works when both dice are the same.
- **Wrapped rows**: a row with an empty roll cell continues the row above.
- **Tables without a die**: a numbered first column (`1`, `2`, `3` …) is used as the die. Otherwise a random row is picked. This can be turned off.

The table name comes from the heading or bold line just above the table, otherwise from its result column.

### Inside results

- **Sub-tables**: `Behind metal doors (d6): 1. brass; 2-3. bronze; 4. gold; 5-6. iron.` is rolled too and becomes `Behind metal doors: bronze.`, with the extra roll shown next to the main one. `(roll d6)`, `(1d6)` and `(roll 2d6 + 1)` work as well. If the list has more options than the die (a d6 with 8 options), the list size is used.
- **Dice**: dice written in a result are rolled with the same rules as table headers and replaced by the total, with the roll shown next to the main one. `In the next week (2d4 days).` becomes `In the next week (5 days).` with `2d4: 5`, and `d12 + d8 days` becomes `13 days` with `d12 + d8: 13`.
- Options in a sub-table are separated by semicolons. A comma works too when the next number follows on (`7. ulcers, 8. vomiting blood`).

### Embeds

Tables in embedded notes, headings and blocks (`![[Encounters#^forest]]`, `![[Loot#Dungeon#Gems]]`) are rolled where they appear. A note embedded twice is rolled twice. An embed of a heading or block that doesn't exist rolls nothing, just as Obsidian shows nothing for it. Embeds written inside inline code are ignored. At most 100 embeds are followed per roll; the popup says so if the limit is reached.

## Commands

| Command | Description |
|---|---|
| Roll all tables in current note | Rolls every table in the active note, tagged or not |

## Settings

| Setting | Description |
|---|---|
| Tag | Notes with this tag get a roll button (default `autoroll`) |
| Floating button | Shows a **Roll tables** button in the corner of tagged notes |
| Header button | Shows a dice icon in the note header of tagged notes |
| Roll tables without a die | Picks a random row from tables without a dice column |
| Roll dice in results | Rolls dice written in a result, such as `2d6 goblins` |
| Roll sub-tables in results | Rolls option lists inside a result, such as `(d6): 1. brass; 2. bronze` |
| Include embedded notes | Also rolls tables in notes embedded with `![[...]]` |
| Table names in "Copy all" | Starts each copied line with the table name |
| Roll values in copied text | Adds the die and number rolled, such as `(d20: 14)` |

## Notes

- Tables in code blocks (other than admonition blocks) and inside `%% comments %%` are skipped.
- The plugin only reads your notes. It does not change them and makes no network requests.

## Installation

Copy `main.js`, `manifest.json` and `styles.css` into `.obsidian/plugins/auto-roller/` in your vault, then enable **Auto Roller** under **Settings -> Community Plugins**. You can also install it with BRAT from this repository.
