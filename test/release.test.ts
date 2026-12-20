import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  hasPendingChangesets,
  nextStep,
  peelRef,
  releaseNotes,
  shouldRelease,
  validatePublishEnv,
  validateRepository,
  waitForStep,
} from '../scripts/release.ts';
import type { GitHubRelease, GitRef, ReleaseStep } from '../scripts/release.ts';

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_TAG_1 = '1111111111111111111111111111111111111111';
const SHA_TAG_2 = '2222222222222222222222222222222222222222';
const RELEASE_SCRIPT = resolve(import.meta.dirname, '../scripts/release.ts');
// Node 22.12–22.17 require --experimental-strip-types to execute .ts files directly;
// Node 22.18+ / 24 / 26 enable type stripping by default (process.features.typescript === 'strip').
const RELEASE_NODE_ARGS = process.features.typescript
  ? [RELEASE_SCRIPT]
  : ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', RELEASE_SCRIPT];

const SAMPLE_CHANGELOG = `# code-inventory

## 0.11.0

### Minor Changes

- Add unified release pipeline.

### Patch Changes

- Fix edge case.

## 0.10.0

### Minor Changes

- Previous release.
`;

const SAMPLE_BODY = `### Minor Changes

- Add unified release pipeline.

### Patch Changes

- Fix edge case.`;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('releaseNotes', () => {
  it('extracts the leading matching version section', () => {
    expect(releaseNotes('0.11.0', SAMPLE_CHANGELOG)).toBe(SAMPLE_BODY);
  });

  it('handles CRLF line endings and single-section changelogs', () => {
    const crlf = '# code-inventory\r\n\r\n## 1.0.0  \r\n\r\n- Initial stable release.\r\n';
    expect(releaseNotes('1.0.0', crlf)).toBe('- Initial stable release.');
  });

  it('parses the repository CHANGELOG.md for the current package.json version', () => {
    const root = resolve(import.meta.dirname, '..');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(releaseNotes(pkg.version, changelog).length).toBeGreaterThan(0);
  });

  it('rejects non-stable versions', () => {
    expect(() => releaseNotes('0.11.0-rc.1', SAMPLE_CHANGELOG)).toThrow(/not a stable/);
    expect(() => releaseNotes('v0.11.0', SAMPLE_CHANGELOG)).toThrow(/not a stable/);
    expect(() => releaseNotes('01.0.0', SAMPLE_CHANGELOG)).toThrow(/not a stable/);
    expect(() => releaseNotes('', SAMPLE_CHANGELOG)).toThrow(/not a stable/);
  });

  it('rejects when the leading section does not match the target version', () => {
    expect(() => releaseNotes('0.10.0', SAMPLE_CHANGELOG)).toThrow(/Leading CHANGELOG\.md section is "## 0\.11\.0"/);
    expect(() => releaseNotes('0.12.0', '# code-inventory\n\nNo headings yet.\n')).toThrow(/no version headings/);
  });

  it('rejects empty release note sections', () => {
    const empty = '# code-inventory\n\n## 0.11.0\n\n\n## 0.10.0\n\n- Old.\n';
    expect(() => releaseNotes('0.11.0', empty)).toThrow(/section "## 0\.11\.0" is empty/);
  });
});

describe('hasPendingChangesets', () => {
  it('returns false when only README.md and config.json are present', () => {
    const dir = makeTempDir('release-changesets-clean-');
    writeFileSync(join(dir, 'README.md'), '# Changesets\n');
    writeFileSync(join(dir, 'config.json'), '{}\n');
    mkdirSync(join(dir, 'subdir.md'));
    expect(hasPendingChangesets(dir)).toBe(false);
  });

  it('ignores readme.md case-insensitively and handles missing directory', () => {
    const dir = makeTempDir('release-changesets-readme-');
    writeFileSync(join(dir, 'readme.md'), '# Changesets\n');
    expect(hasPendingChangesets(dir)).toBe(false);
    expect(hasPendingChangesets(join(dir, 'does-not-exist'))).toBe(false);
  });

  it('returns true when a pending changeset markdown file exists', () => {
    const dir = makeTempDir('release-changesets-pending-');
    writeFileSync(join(dir, 'README.md'), '# Changesets\n');
    writeFileSync(join(dir, 'gentle-otters-run.md'), '---\n"code-inventory": patch\n---\n\nFix bug.\n');
    expect(hasPendingChangesets(dir)).toBe(true);
  });
});

describe('shouldRelease', () => {
  it('returns true when version is stable, no pending changesets, changelog matches, and tag is absent', () => {
    const decision = shouldRelease({
      version: '0.11.0',
      changelog: SAMPLE_CHANGELOG,
      pendingChangesets: false,
      refs: [{ ref: 'refs/tags/v0.11.0-rc.1', object: { type: 'commit', sha: SHA_A } }],
    });
    expect(decision.shouldRelease).toBe(true);
  });

  it('returns false on push when tag already exists, and true when force is set', () => {
    const refs: GitRef[] = [{ ref: 'refs/tags/v0.11.0', object: { type: 'commit', sha: SHA_A } }];
    expect(
      shouldRelease({
        version: '0.11.0',
        changelog: SAMPLE_CHANGELOG,
        pendingChangesets: false,
        refs,
      }).shouldRelease,
    ).toBe(false);

    expect(
      shouldRelease({
        version: '0.11.0',
        changelog: SAMPLE_CHANGELOG,
        pendingChangesets: false,
        refs,
        force: true,
      }).shouldRelease,
    ).toBe(true);
  });

  it('returns false when pending changesets exist, version is unstable, or changelog mismatches', () => {
    expect(
      shouldRelease({
        version: '0.11.0',
        changelog: SAMPLE_CHANGELOG,
        pendingChangesets: true,
        refs: [],
        force: true,
      }).shouldRelease,
    ).toBe(false);

    expect(
      shouldRelease({
        version: '0.11.0-alpha.1',
        changelog: SAMPLE_CHANGELOG,
        pendingChangesets: false,
        refs: [],
        force: true,
      }).shouldRelease,
    ).toBe(false);

    expect(
      shouldRelease({
        version: '0.12.0',
        changelog: SAMPLE_CHANGELOG,
        pendingChangesets: false,
        refs: [],
        force: true,
      }).shouldRelease,
    ).toBe(false);
  });
});

describe('peelRef', () => {
  it('returns commit refs without invoking fetchTag', () => {
    const ref: GitRef = { ref: 'refs/tags/v0.11.0', object: { type: 'commit', sha: SHA_A } };
    let called = false;
    const peeled = peelRef(ref, () => {
      called = true;
      throw new Error('should not be called');
    });
    expect(called).toBe(false);
    expect(peeled).toEqual(ref);
  });

  it('peels single and nested annotated tags to the underlying commit', () => {
    const annotated: GitRef = { ref: 'refs/tags/v0.11.0', object: { type: 'tag', sha: SHA_TAG_1 } };
    const peeled = peelRef(annotated, (sha) => {
      if (sha === SHA_TAG_1) {
        return { sha: SHA_TAG_1, object: { type: 'tag', sha: SHA_TAG_2 } };
      }
      if (sha === SHA_TAG_2) {
        return { sha: SHA_TAG_2, object: { type: 'commit', sha: SHA_A } };
      }
      throw new Error(`unexpected sha ${sha}`);
    });
    expect(peeled).toEqual({
      ref: 'refs/tags/v0.11.0',
      object: { type: 'commit', sha: SHA_A },
    });
  });

  it('guards against cyclic or excessively nested tag objects', () => {
    const cyclic: GitRef = { ref: 'refs/tags/v0.11.0', object: { type: 'tag', sha: SHA_TAG_1 } };
    expect(() => peelRef(cyclic, () => ({ sha: SHA_TAG_1, object: { type: 'tag', sha: SHA_TAG_1 } }))).toThrow(
      /maximum peel depth/,
    );
  });
});

describe('nextStep', () => {
  const mainRef: GitRef = { ref: 'refs/heads/main', object: { type: 'commit', sha: SHA_A } };
  const tagRef: GitRef = { ref: 'refs/tags/v0.11.0', object: { type: 'commit', sha: SHA_A } };

  it('returns create-tag when neither tag nor release exists', () => {
    expect(nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef], [])).toBe('create-tag');
  });

  it('returns create-release when tag points to sha and no release exists', () => {
    expect(nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, tagRef], [])).toBe('create-release');
  });

  it('returns done when tag and published release match (ignoring CRLF)', () => {
    const release: GitHubRelease = {
      id: 42,
      tag_name: 'v0.11.0',
      body: SAMPLE_BODY.replace(/\n/g, '\r\n') + '\r\n',
      draft: false,
      prerelease: false,
    };
    expect(nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, tagRef], [release])).toBe('done');
  });

  it('rejects when refs/heads/main is missing or moved past GITHUB_SHA', () => {
    expect(() => nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [], [])).toThrow(/refs\/heads\/main not found/);
    const movedMain: GitRef = { ref: 'refs/heads/main', object: { type: 'commit', sha: SHA_B } };
    expect(() => nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [movedMain], [])).toThrow(/refs\/heads\/main points to/);
  });

  it('rejects conflicting or unpeeled tag refs', () => {
    const wrongShaTag: GitRef = { ref: 'refs/tags/v0.11.0', object: { type: 'commit', sha: SHA_B } };
    expect(() => nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, wrongShaTag], [])).toThrow(/already exists on/);

    const unpeeledTag: GitRef = { ref: 'refs/tags/v0.11.0', object: { type: 'tag', sha: SHA_TAG_1 } };
    expect(() => nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, unpeeledTag], [])).toThrow(
      /points to tag .* expected commit/,
    );
  });

  it('rejects draft, duplicate, orphan, prerelease, or mismatched releases', () => {
    const draft: GitHubRelease = { id: 1, tag_name: 'v0.11.0', body: SAMPLE_BODY, draft: true, prerelease: false };
    expect(() => nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, tagRef], [draft])).toThrow(/Draft release #1/);

    const published: GitHubRelease = { id: 2, tag_name: 'v0.11.0', body: SAMPLE_BODY, draft: false, prerelease: false };
    expect(() =>
      nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, tagRef], [published, { ...published, id: 3 }]),
    ).toThrow(/Multiple published releases/);

    expect(() => nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef], [published])).toThrow(
      /exists without a matching refs\/tags\/v0\.11\.0/,
    );

    expect(() =>
      nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, tagRef], [{ ...published, prerelease: true }]),
    ).toThrow(/marked as prerelease/);

    expect(() =>
      nextStep(SHA_A, 'v0.11.0', SAMPLE_BODY, [mainRef, tagRef], [{ ...published, body: 'Different notes' }]),
    ).toThrow(/different release notes/);
  });
});

describe('waitForStep', () => {
  it('returns immediately when the expected step is observed on the first attempt', async () => {
    const delays: number[] = [];
    const result = await waitForStep('done', () => 'done', {
      delayMs: 50,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(result).toBe('done');
    expect(delays).toEqual([]);
  });

  it('polls until one of the expected steps is reached', async () => {
    const sequence: ReleaseStep[] = ['create-tag', 'create-tag', 'create-release'];
    const delays: number[] = [];
    let index = 0;

    const result = await waitForStep(['create-release', 'done'], () => sequence[index++] ?? 'create-tag', {
      maxAttempts: 5,
      delayMs: 25,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result).toBe('create-release');
    expect(delays).toEqual([25, 25]);
  });

  it('throws on timeout when expected step is never reached', async () => {
    const delays: number[] = [];
    await expect(
      waitForStep('done', () => 'create-release', {
        maxAttempts: 3,
        delayMs: 10,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toThrow(/Timed out waiting for release step done after 3 attempt/);
    expect(delays).toEqual([10, 10]);
  });

  it('propagates check errors immediately without retrying', async () => {
    let calls = 0;
    await expect(
      waitForStep(
        'done',
        () => {
          calls += 1;
          throw new Error('invariant broken');
        },
        { maxAttempts: 5, delayMs: 10, sleep: async () => {} },
      ),
    ).rejects.toThrow('invariant broken');
    expect(calls).toBe(1);
  });
});

describe('environment guards', () => {
  const validEnv: NodeJS.ProcessEnv = {
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_PROTECTED: 'true',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REPOSITORY: 'Huldoser/code-inventory',
    GITHUB_SHA: SHA_A,
  };

  it('validates repository names strictly', () => {
    expect(validateRepository('Huldoser/code-inventory')).toBe('Huldoser/code-inventory');
    expect(validateRepository('my-org/repo.name_1')).toBe('my-org/repo.name_1');
    expect(() => validateRepository(undefined)).toThrow(/Invalid or missing GITHUB_REPOSITORY/);
    expect(() => validateRepository('Huldoser/..')).toThrow(/Invalid GITHUB_REPOSITORY/);
    expect(() => validateRepository('Huldoser/code-inventory/extra')).toThrow(/Invalid or missing GITHUB_REPOSITORY/);
    expect(() => validateRepository('Huldoser/code-inventory;rm')).toThrow(/Invalid or missing GITHUB_REPOSITORY/);
  });

  it('accepts valid push and workflow_dispatch publish environments', () => {
    expect(validatePublishEnv(validEnv, `${SHA_A}\n`)).toEqual({
      repository: 'Huldoser/code-inventory',
      sha: SHA_A,
      eventName: 'push',
    });
    expect(validatePublishEnv({ ...validEnv, GITHUB_EVENT_NAME: 'workflow_dispatch' }, SHA_A).eventName).toBe(
      'workflow_dispatch',
    );
  });

  it('rejects unsafe publish environments', () => {
    expect(() => validatePublishEnv({ ...validEnv, GITHUB_REF: 'refs/heads/feature' }, SHA_A)).toThrow(/GITHUB_REF/);
    expect(() => validatePublishEnv({ ...validEnv, GITHUB_REF_PROTECTED: 'false' }, SHA_A)).toThrow(
      /GITHUB_REF_PROTECTED/,
    );
    expect(() => validatePublishEnv({ ...validEnv, GITHUB_EVENT_NAME: 'pull_request' }, SHA_A)).toThrow(
      /GITHUB_EVENT_NAME/,
    );
    expect(() => validatePublishEnv({ ...validEnv, GITHUB_REPOSITORY: 'bad repo' }, SHA_A)).toThrow(
      /GITHUB_REPOSITORY/,
    );
    expect(() => validatePublishEnv({ ...validEnv, GITHUB_SHA: 'not-a-sha' }, SHA_A)).toThrow(/invalid GITHUB_SHA/);
    expect(() => validatePublishEnv(validEnv, SHA_B)).toThrow(/does not match git HEAD/);
  });
});

describe('release script CLI', () => {
  it('writes should-release=false to GITHUB_OUTPUT without network when pending changesets exist', () => {
    const dir = makeTempDir('release-cli-detect-');
    const outputFile = join(dir, 'github-output.txt');
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'code-inventory', version: '0.11.0' }));
    writeFileSync(join(dir, 'CHANGELOG.md'), SAMPLE_CHANGELOG);
    mkdirSync(join(dir, '.changeset'));
    writeFileSync(join(dir, '.changeset', 'pending-change.md'), '---\n"code-inventory": patch\n---\n\nChange.\n');

    const result = spawnSync(process.execPath, [...RELEASE_NODE_ARGS, '--detect'], {
      cwd: dir,
      env: { ...process.env, GITHUB_OUTPUT: outputFile, GITHUB_EVENT_NAME: 'push' },
      encoding: 'utf8',
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('should-release=false');
    expect(readFileSync(outputFile, 'utf8')).toBe('should-release=false\nversion=0.11.0\n');
  });

  it('rejects unknown CLI arguments', () => {
    const result = spawnSync(process.execPath, [...RELEASE_NODE_ARGS, '--unknown'], { encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Usage: node scripts/release.ts');
  });
});
