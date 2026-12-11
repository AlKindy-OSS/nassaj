# Monthly design-skill review (agent instructions)

When the user writes «راجع أدوات التصميم», do exactly this.
You report facts; you never change files yourself.

1. Run, from any directory (`$NASSAJ_DESIGN_SKILL` is this release's vendored skill folder):

   ```bash
   node "$NASSAJ_DESIGN_SKILL/../../../../scripts/design-skill-review.mjs" "$NASSAJ_DESIGN_SKILL/../../../.."
   ```

   It prints JSON facts. Exit 1 means the review itself failed: say so in one line and stop.
2. Reply in Arabic in at most 10 short lines, from the JSON only:
   - the current version (`current.skillTag`) and how many days since the last review (`current.ageDays`);
   - `recommendation`: `up_to_date` → no newer stable release; `eligible` → `target.skillTag` can be adopted;
     `never` → it must not be adopted;
   - every item of `redFlags`, one line each, in plain words;
   - what changed: count of added, changed and removed files (`tree`), and the detector difference on
     the Arabic sample page (`detector.added`, `detector.removed`).
   Do not add advice the facts do not support, and do not soften a red flag.
3. End with one choices fence. Offer «اعتمد» only when `recommendation` is `eligible`:

   ````
   ```choices
   اعتمد
   أجّل شهراً
   فصّل
   ```
   ````

4. On the user's pick:
   - «فصّل»: show the JSON facts in more detail. Still no file changes.
   - «أجّل شهراً» and «اعتمد»: do not edit, vendor, or commit anything yourself. The pin moves only
     through `scripts/design-skill-bump.mjs` (`--defer`, or the target version), which refuses any
     red flag and makes one local commit.

After any bump, run `npm run permission:inventory:check` in the checkout. Only
`scripts/live-browser.js` and `scripts/modern-screenshot.umd.js` are classified as vendored page
scripts; a new or moved fetch site anywhere else fails that check and needs a human review.

In this copy, `hooks` is limited to `hooks ignore-value` (it writes the project's own
`.impeccable/config.json`); the other hooks verbs and `doctor --fix` are refused, so automatic
hooks are not available.

The «اعتمد» button is a convenience, not a security boundary: anyone who can drive the agent can
run the bump. The gate is the owner-run release (owner decision, option C, 2026-12-11, ADR-251);
nothing reaches a node until the owner releases it.
