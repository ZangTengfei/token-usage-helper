import assert from 'node:assert/strict';
import test from 'node:test';
import { describe, newer, nextVersion } from './next-version.mjs';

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

test('the pull request lists features and fixes without their prefixes', () => {
  const result = nextVersion('0.5.26', [fix, feat, ...chores]);
  assert.deepEqual(result.notes, [['新功能', ['新增 Linux x64 AppImage 客户端 (#15)']], ['修复', ['裁剪 Codex 过期会话 (#14)']]]);
  const body = describe({ released: '0.5.26', ...result });
  assert.match(body, /从 0\.5\.26 升至 0\.6\.0/);
  assert.match(body, /### 新功能\n\n- 新增 Linux x64 AppImage 客户端 \(#15\)\n\n### 修复\n\n- 裁剪 Codex/);
  assert.doesNotMatch(body, /补充发版说明/);
});

test('versions compare numerically, so a merged bump awaiting release is detected', () => {
  assert.equal(newer('0.5.26', '0.5.25'), true);
  assert.equal(newer('0.10.0', '0.9.9'), true);
  assert.equal(newer('0.5.25', '0.5.25'), false);
  assert.equal(newer('0.5.9', '0.5.10'), false);
});
