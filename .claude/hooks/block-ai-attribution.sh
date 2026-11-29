#!/bin/sh
# PreToolUse hook (Bash): refuse commands that would add Claude/AI attribution
# to a commit or pull request. See CLAUDE.md.
input=$(cat)
if printf '%s' "$input" | grep -qiE 'Co-Authored-By:[^"]*(Claude|anthropic)|Claude-Session:|noreply@anthropic\.com|Generated with \[?Claude Code'; then
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"Repository rule (CLAUDE.md): commits and pull requests must be authored as gmiddleton with no Claude attribution. Remove the Co-Authored-By / Claude-Session / Generated with Claude Code lines and retry."}}'
fi
exit 0
