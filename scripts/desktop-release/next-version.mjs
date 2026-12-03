// Decides what a push to main releases, from the client version and the commit subjects since the last release tag.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { readVersion } from './version.mjs';

const subject = /^(\w+)(?:\([^)]*\))?(!)?:\s*(.+)$/;
const sections = [['feat', '新功能'], ['fix', '修复'], ['perf', '性能']];
const parts = version => version.split('.').map(Number);

export function newer(a, b) {
  const [x, y] = [parts(a), parts(b)];
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

// feat raises the minor version, fix and perf the patch version; docs, ci, chore and the rest do not release.
// A breaking change (`feat!:`) raises the major version only from 1.0 on; before that it counts as a feature.
export function nextVersion(released, subjects) {
  const commits = subjects.map(line => subject.exec(line.trim())).filter(Boolean)
    .map(([, type, breaking, text]) => ({ type, breaking: Boolean(breaking), text }));
  const [major, minor, patch] = parts(released);
  const notes = sections.map(([type, title]) => [title, commits.filter(c => c.type === type).map(c => c.text)])
    .filter(([, items]) => items.length);
  let version = '';
  if (commits.some(c => c.breaking) && major > 0) version = `${major + 1}.0.0`;
  else if (commits.some(c => c.breaking || c.type === 'feat')) version = `${major}.${minor + 1}.0`;
  else if (notes.length) version = `${major}.${minor}.${patch + 1}`;
  return { version, notes };
}

// A client version above the last tag is released as it is: a hand-picked version merged to main,
// or a bump whose release has not finished. Otherwise the commits since the tag decide.
export function plan({ released, current, subjects }) {
  const next = nextVersion(released, subjects);
  if (newer(current, released)) return { action: 'release', version: current, notes: next.notes };
  return next.version ? { action: 'bump', ...next } : { action: 'none', version: '', notes: [] };
}

// Shown to users in the update prompt, so pull request numbers are dropped.
export function releaseNotes({ version, notes }) {
  const text = notes.map(([title, items]) => `${title}\n${items.map(item => `- ${item.replace(/\s*\(#\d+\)$/, '')}`).join('\n')}`).join('\n\n');
  return text || `版本 ${version} 例行更新`;
}

async function run() {
  const git = (...argv) => execFileSync('git', argv, { encoding: 'utf8' }).trim();
  const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*');
  const released = tag.slice(1);
  const result = plan({ released, current: await readVersion(), subjects: git('log', '--format=%s', `${tag}..HEAD`).split('\n') });
  console.log({ release: `main 上的 ${result.version} 尚未发布，开始发版`, bump: `${released} → ${result.version}`,
    none: `${tag} 之后没有 feat、fix 或 perf，不需要发版` }[result.action]);
  let output = `action=${result.action}\nversion=${result.version}\n`;
  if (result.version) {
    const notes = process.env.RELEASE_NOTES?.trim() || releaseNotes(result);
    console.log(`更新说明：\n${notes}`);
    const mark = `NOTES_${randomUUID()}`;
    output += `notes<<${mark}\n${notes}\n${mark}\n`;
  }
  await appendFile(process.env.GITHUB_OUTPUT, output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
