# Instructions for Claude

## Commits
- All commits must be authored and committed as the repository owner (gmiddleton), never as Claude.
- Use `gmiddleton <5668523+gmiddleton@users.noreply.github.com>` (GitHub blocks pushes that expose the private email):
  `git config user.name gmiddleton && git config user.email 5668523+gmiddleton@users.noreply.github.com`
- Do not add `Co-Authored-By: Claude …`, `Claude-Session: …` or any other Claude/AI attribution trailers to commit messages.
- Do not add "Generated with Claude Code" or similar attribution to pull request descriptions.
- Enforced by `.claude/settings.json` (attribution disabled) and the `.claude/hooks/block-ai-attribution.sh` PreToolUse hook. Do not remove or bypass them.
