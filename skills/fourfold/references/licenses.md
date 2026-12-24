# License conditions

This is a working list, not legal advice. Read the license text of the source. If a condition is not met by the output, do not publish.

| License | Condition when you publish a changed copy | How the output meets it |
| --- | --- | --- |
| MIT, ISC, BSD | Keep the copyright line and the license text | The license files are copied unchanged |
| Apache-2.0 | Also keep NOTICE files, and mark changed files | Changed Markdown and YAML files carry a notice. `CHANGES.md` lists every change |
| MPL-2.0 | Changed files stay under MPL-2.0, and their source is available | The repo is public and keeps the license |
| GPL, LGPL, AGPL | The whole work stays under the same license, with dated change notices and full source | The repo is public, keeps the license, and the notices have a date |
| CC-BY-4.0, CC-BY-SA-4.0 | Name the author, link the license and say what changed. SA: use the same license | The README names the author, the source and the license |
| Unlicense, CC0, MIT-0 | None | The license files are copied anyway |
| Non-commercial, custom, source-available | Depends on the terms | The user must read them first |
| No license | Nobody but the author may publish it | Local use only, unless the author permits more |
| No derivatives | Changed copies may not be published | Local use only, unless the author permits more |

Files that Fourfold adds (`adapters/run/*.mjs`) are under the MIT License and say so in their first lines.

A repo and its folders can have different licenses. Parts under MIT, MIT-0, ISC, BSD, Apache-2.0, Unlicense and CC0 may stand side by side, because each license text stays in place. Any other mix needs the user's review. The script checks the repo, every skill, every `license` field and every folder with its own license text. A field without a license text counts as unclear, because most licenses require the text.
