// Works out the next release for the publish workflow.
//   version  = max(package.json version, latest v* tag + 1 patch)
//   previous = latest v* tag ('' if none)
// Writes `version` and `previous` to $GITHUB_OUTPUT (or stdout) and the commit list
// since the previous tag to release-notes.md.
import { execSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const sh = (cmd) => execSync(cmd, { encoding: 'utf8' }).trim();
const parse = (v) => v.split('.').map(Number);
const compare = (a, b) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) {
      return x[i] - y[i];
    }
  }
  return 0;
};

const pkgVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
const tags = sh("git tag --list 'v*'")
  .split('\n')
  .map((t) => t.trim())
  .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
  .sort((a, b) => compare(b.slice(1), a.slice(1)));
const previous = tags[0] ?? '';

let version = pkgVersion;
if (previous) {
  const [major, minor, patch] = parse(previous.slice(1));
  const bumped = `${major}.${minor}.${patch + 1}`;
  version = compare(pkgVersion, bumped) > 0 ? pkgVersion : bumped;
}

const range = previous ? `${previous}..HEAD` : 'HEAD';
const commits = sh(`git log --no-merges --format='- %s (%h)' ${range}`);
writeFileSync(
  'release-notes.md',
  `${commits || '- Maintenance release'}\n${previous ? `\n**Full changelog:** ${previous}...v${version}\n` : ''}`,
);

const out = `version=${version}\nprevious=${previous}\n`;
if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, out);
}
process.stdout.write(out);
