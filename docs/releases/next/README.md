# Release-note fragments of the next version (T-2213, ADR-256)

Every feature or fix commit that users or operators should hear about adds **one fragment** here,
in the same commit: `docs/releases/next/<ID>.md`, where `<ID>` is its board id (`T-2213.md`,
`B-1980.md`). Name that id in the commit subject too, e.g. `feat(chat): steer a live turn (T-2208)`.

```markdown
## notes

- Arabic line for docs/releases/<version>.md (plain, no secrets, no host names).
- The same line in English.

## ar

- عنصر «ما الجديد» يراه المستخدم، بلغة بسيطة.

## en

- The same "What's new" item, in plain English.
```

- `## notes` is required: one or more lines for the release notes.
- `## ar` and `## en` are the "What's new" dialog items. Add them only for a change users see, and
  always both. A bullet may continue on indented lines.
- A commit with nothing to announce adds no fragment and carries the trailer `Release-Notes: none`.
  `chore`, `test` and `docs` commits need neither.
- Do not edit `docs/releases/<version>.md` or `highlights.ts` for a new change: the release builds
  the notes and the "What's new" entry from the fragments in the released commit, and open-next
  removes exactly those fragments. A fragment added after the released commit stays for the next
  version.
