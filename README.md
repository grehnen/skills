# Skills

My agent skills for everyday git and GitHub work, plus a collection of [third-party skills](#third-party-skills) I use. Each skill is a small `SKILL.md` that works with any agent that supports skills.

## Installation

With the [skills CLI](https://github.com/vercel-labs/skills):

```bash
bunx skills add -g grehnen/skills --skill gitmoji gh-body-editing orchestrate
```

Or as a Claude Code plugin:

```
/plugin marketplace add grehnen/skills
/plugin install grehnen-skills@grehnen
```

For Claude Code in the cloud, add the marketplace at [claude.ai/customize/plugins](https://claude.ai/customize/plugins) and install the plugins there.

## Reference

- **[gitmoji](./skills/gitmoji/SKILL.md)**: Write a single commit message prefixed with the most specific gitmoji.
- **[gh-body-editing](./skills/gh-body-editing/SKILL.md)**: Edit a multi-line GitHub issue or PR body through a temp file and `--body-file`.
- **[orchestrate](./skills/orchestrate/SKILL.md)**: Act as a pure orchestrator that delegates exploration, implementation, and review to subagents.

## Third-party skills

`third-party/` holds copies of other people's skills, which I may have modified. Each group is its own plugin, so a group can be listed without being installed:

- **general**: useful in any project.
- **cloudflare**: for projects on Cloudflare. Add these to the project that needs them, and commit the result:

  ```bash
  bunx skills add grehnen/skills --skill cloudflare workers-best-practices
  ```

`third-party/lock.json` records the repo and commit each copy came from. The skills belong to their authors. Their licenses are in each group's `licenses/` folder, or in the skill's own folder.

### Adding and removing skills

```bash
bun run third-party add owner/repo <group> <skill>
bun run third-party remove <skill>
```

A new group gets its own entry in `.claude-plugin/marketplace.json`. Removing a skill also deletes its patch, and removing the last skill in a group deletes the group.

### Modifying a skill

Edit the copy in `third-party/`, then save the change as a patch in `patches/`:

```bash
bun run third-party patch
```

Skills under the Apache license (`frontend-design` and the Cloudflare ones) require a note in each modified file saying that it was changed.

### Updating

A weekly workflow runs `bun run third-party update` and opens a PR when a skill has changed upstream. It reapplies the patches. A skill whose patch conflicts with the new version stays at its old version, and the workflow run fails to flag it. To fix that, move the skill to the new version by hand: remove it, add it again, redo the change and save the patch.

## Updating the gitmoji list

The gitmoji reference is generated from the [upstream gitmoji list](https://github.com/carloscuesta/gitmoji), plus a custom 🤖 entry for agent tooling. To regenerate it:

```bash
bun run update-gitmojis
```

A weekly workflow runs the same script and opens a PR when the list changes.
