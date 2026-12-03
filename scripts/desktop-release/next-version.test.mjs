import assert from 'node:assert/strict';
import test from 'node:test';
import { newer, nextVersion, plan, releaseNotes } from './next-version.mjs';

const fix = 'fix(repo): 裁剪 Codex 过期会话 (#14)';
const feat = 'feat(repo): 新增 Linux x64 AppImage 客户端 (#15)';
const chores = ['chore(repo): 将客户端版本升至 0.5.26 (#16)', 'docs(repo): 补充发版说明 (#10)', 'ci: 调整缓存', 'Merge branch main'];

test('the highest-ranking commit type since the last release decides the bump', () => {
  assert.equal(nextVersion('0.5.26', [...chores, fix]).version, '0.5.27');
  assert.equal(nextVersion('0.5.26', ['perf: 减少扫描次数']).version, '0.5.27');
  assert.equal(nextVersion('0.5.26', [fix, feat, ...chores]).version, '0.6.0');
  assert.equal(nextVersion('0.5.26', chores).version, '');
  assert.equal(nextVersion('0.5.26', []).version, '');
});

test('breaking changes raise the major version only after 1.0', () => {
  assert.equal(nextVersion('0.5.26', ['fix(repo)!: 更换缓存格式']).version, '0.6.0');
  assert.equal(nextVersion('1.2.3', ['feat!: 更换缓存格式']).version, '2.0.0');
  assert.equal(nextVersion('1.2.3', [feat]).version, '1.3.0');
});

test('release notes list features and fixes without prefixes or pull request numbers', () => {
  const result = nextVersion('0.5.26', [fix, feat, ...chores]);
  assert.deepEqual(result.notes, [['新功能', ['新增 Linux x64 AppImage 客户端 (#15)']], ['修复', ['裁剪 Codex 过期会话 (#14)']]]);
  assert.equal(releaseNotes(result), '新功能\n- 新增 Linux x64 AppImage 客户端\n\n修复\n- 裁剪 Codex 过期会话');
  assert.equal(releaseNotes({ version: '0.5.27', notes: [] }), '版本 0.5.27 例行更新');
});

test('a push to main releases an unreleased version, bumps for features and fixes, or does nothing', () => {
  assert.deepEqual(plan({ released: '0.5.26', current: '0.5.26', subjects: [fix, ...chores] }),
    { action: 'bump', version: '0.5.27', notes: [['修复', ['裁剪 Codex 过期会话 (#14)']]] });
  assert.deepEqual(plan({ released: '0.5.26', current: '0.5.26', subjects: chores }), { action: 'none', version: '', notes: [] });
  // A hand-picked version wins over the computed one and keeps the notes of what it ships.
  const manual = plan({ released: '0.5.26', current: '0.7.0', subjects: [fix, 'chore(repo): 将客户端版本升至 0.7.0'] });
  assert.equal(manual.action, 'release');
  assert.equal(manual.version, '0.7.0');
  assert.equal(releaseNotes(manual), '修复\n- 裁剪 Codex 过期会话');
});

test('versions compare numerically, so a merged bump awaiting release is detected', () => {
  assert.equal(newer('0.5.26', '0.5.25'), true);
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('0.5.25', '0.5.25'), false);
  assert.equal(newer('0.5.9', '0.5.10'), false);
});
