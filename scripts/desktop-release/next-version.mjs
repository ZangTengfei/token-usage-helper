// Derives the next client version from the commit subjects merged since the last release tag.
import { execFileSync } from 'node:child_process';
import { appendFile, writeFile } from 'node:fs/promises';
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

export function describe({ released, version, notes }) {
  const lists = notes.map(([title, items]) => `### ${title}\n\n${items.map(item => `- ${item}`).join('\n')}`).join('\n\n');
  return `将客户端版本从 ${released} 升至 ${version}，由 \`v${released}\` 之后合并的提交自动推算：有 feat 升次版本，只有 fix 或 perf 升补丁位。\n\n${lists}\n\n` +
    `main 有新提交时本 PR 会自动更新。合并后在 Actions 运行「发布 Token 用量助手」，版本号填 ${version}，上面的列表可作为更新说明的底稿。\n`;
}

async function run() {
  const git = (...argv) => execFileSync('git', argv, { encoding: 'utf8' }).trim();
  const tag = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*');
  const released = tag.slice(1);
  const current = await readVersion();
  let result = { version: '', notes: [] };
  // A merged bump that has not been released yet already covers everything on main.
  if (newer(current, released)) console.log(`main 已是 ${current}，等待发版，不再升版`);
  else {
    result = nextVersion(released, git('log', '--format=%s', `${tag}..HEAD`).split('\n'));
    console.log(result.version ? `${released} → ${result.version}` : `${tag} 之后没有 feat、fix 或 perf，不需要升版`);
  }
  if (result.version) await writeFile(process.env.RELEASE_PR_BODY, describe({ released, ...result }));
  await appendFile(process.env.GITHUB_OUTPUT, `version=${result.version}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
