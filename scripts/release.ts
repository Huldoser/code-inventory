import { execFileSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const STABLE_VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const STABLE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA_RE = /^[0-9a-f]{40}$/;
const REPOSITORY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const MAX_TAG_PEEL_DEPTH = 10;

export interface GitRef {
  ref: string;
  object: {
    type: string;
    sha: string;
  };
}

export interface GitTagObject {
  sha: string;
  object: {
    type: string;
    sha: string;
  };
}

export interface GitHubRelease {
  id: number;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft: boolean;
  prerelease: boolean;
  target_commitish?: string;
  html_url?: string;
}

export interface ShouldReleaseInput {
  version: string;
  changelog: string;
  pendingChangesets: boolean;
  refs: readonly GitRef[];
  force?: boolean;
}

export interface ReleaseDecision {
  shouldRelease: boolean;
  reason: string;
}

export type ReleaseStep = 'create-tag' | 'create-release' | 'done';

export interface WaitForStepOptions {
  maxAttempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PublishContext {
  repository: string;
  sha: string;
  eventName: 'push' | 'workflow_dispatch';
}

export function isStableVersion(version: string): boolean {
  return STABLE_VERSION_RE.test(version);
}

function normalizeText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

export function releaseNotes(version: string, changelog: string): string {
  if (!isStableVersion(version)) {
    throw new Error(`Version "${version}" is not a stable x.y.z version`);
  }

  const lines = changelog.replace(/\r\n/g, '\n').split('\n');
  let startIndex = -1;
  let leadingHeading = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) {
      continue;
    }
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      startIndex = i;
      leadingHeading = match[1] ?? '';
      break;
    }
  }

  if (startIndex === -1) {
    throw new Error(`CHANGELOG.md has no version headings; expected "## ${version}"`);
  }

  if (leadingHeading !== version) {
    throw new Error(`Leading CHANGELOG.md section is "## ${leadingHeading}", expected "## ${version}"`);
  }

  const bodyLines: string[] = [];
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) {
      continue;
    }
    if (/^##\s+/.test(line)) {
      break;
    }
    bodyLines.push(line);
  }

  const body = bodyLines.join('\n').trim();
  if (body.length === 0) {
    throw new Error(`CHANGELOG.md section "## ${version}" is empty`);
  }

  return body;
}

export function hasPendingChangesets(dir: string): boolean {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }

  return entries.some((entry) => {
    if (!entry.isFile()) {
      return false;
    }
    const lower = entry.name.toLowerCase();
    return lower.endsWith('.md') && lower !== 'readme.md';
  });
}

export function shouldRelease(input: ShouldReleaseInput): ReleaseDecision {
  if (!isStableVersion(input.version)) {
    return {
      shouldRelease: false,
      reason: `Version "${input.version}" is not a stable x.y.z version`,
    };
  }

  if (input.pendingChangesets) {
    return {
      shouldRelease: false,
      reason: 'Pending changesets exist in .changeset/',
    };
  }

  try {
    releaseNotes(input.version, input.changelog);
  } catch (error) {
    return {
      shouldRelease: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }

  const tagName = `v${input.version}`;
  const expectedRef = `refs/tags/${tagName}`;
  const tagExists = input.refs.some((ref) => ref.ref === expectedRef);

  if (tagExists) {
    if (input.force) {
      return {
        shouldRelease: true,
        reason: `Tag ${tagName} already exists on origin; continuing due to workflow_dispatch retry`,
      };
    }
    return {
      shouldRelease: false,
      reason: `Tag ${tagName} already exists on origin`,
    };
  }

  return {
    shouldRelease: true,
    reason: `Ready to release ${tagName}`,
  };
}

export function peelRef(ref: GitRef, fetchTag: (sha: string) => GitTagObject): GitRef {
  if (ref.object.type !== 'tag') {
    return ref;
  }

  let current = ref.object;
  for (let depth = 0; depth < MAX_TAG_PEEL_DEPTH; depth += 1) {
    if (!SHA_RE.test(current.sha)) {
      throw new Error(`Invalid tag object SHA "${current.sha}" while peeling ${ref.ref}`);
    }
    const tagObject = fetchTag(current.sha);
    current = tagObject.object;
    if (current.type !== 'tag') {
      return {
        ref: ref.ref,
        object: {
          type: current.type,
          sha: current.sha,
        },
      };
    }
  }

  throw new Error(`Tag ${ref.ref} exceeded maximum peel depth (${MAX_TAG_PEEL_DEPTH})`);
}

export function nextStep(
  sha: string,
  tag: string,
  body: string,
  refs: readonly GitRef[],
  releases: readonly GitHubRelease[],
): ReleaseStep {
  if (!SHA_RE.test(sha)) {
    throw new Error(`Invalid commit SHA "${sha}"`);
  }
  if (!STABLE_TAG_RE.test(tag)) {
    throw new Error(`Invalid release tag "${tag}"`);
  }

  const normalizedBody = normalizeText(body);
  if (normalizedBody.length === 0) {
    throw new Error(`Release notes for ${tag} must not be empty`);
  }

  const mainRef = refs.find((ref) => ref.ref === 'refs/heads/main');
  if (!mainRef) {
    throw new Error('refs/heads/main not found on remote');
  }
  if (mainRef.object.type !== 'commit' || mainRef.object.sha !== sha) {
    throw new Error(`refs/heads/main points to ${mainRef.object.type} ${mainRef.object.sha}, expected commit ${sha}`);
  }

  const tagRef = refs.find((ref) => ref.ref === `refs/tags/${tag}`);
  if (tagRef) {
    if (tagRef.object.type !== 'commit') {
      throw new Error(`Tag ${tag} points to ${tagRef.object.type} ${tagRef.object.sha}, expected commit ${sha}`);
    }
    if (tagRef.object.sha !== sha) {
      throw new Error(`Tag ${tag} already exists on ${tagRef.object.sha}, expected ${sha}`);
    }
  }

  const matchingReleases = releases.filter((release) => release.tag_name === tag);
  const draft = matchingReleases.find((release) => release.draft);
  if (draft) {
    throw new Error(
      `Draft release #${draft.id} already exists for ${tag}; delete or publish it manually before retrying`,
    );
  }
  if (matchingReleases.length > 1) {
    throw new Error(`Multiple published releases (${matchingReleases.length}) found for ${tag}`);
  }

  const existing = matchingReleases[0];
  if (existing) {
    if (!tagRef) {
      throw new Error(`Release #${existing.id} for ${tag} exists without a matching refs/tags/${tag} ref`);
    }
    if (existing.prerelease) {
      throw new Error(`Existing release #${existing.id} for ${tag} is marked as prerelease`);
    }
    if (normalizeText(existing.body ?? '') !== normalizedBody) {
      throw new Error(`Existing release #${existing.id} for ${tag} has different release notes than CHANGELOG.md`);
    }
    return 'done';
  }

  return tagRef ? 'create-release' : 'create-tag';
}

export async function waitForStep(
  expected: ReleaseStep | readonly ReleaseStep[],
  check: () => ReleaseStep | Promise<ReleaseStep>,
  options: WaitForStepOptions = {},
): Promise<ReleaseStep> {
  const accepted: readonly ReleaseStep[] = typeof expected === 'string' ? [expected] : expected;
  const maxAttempts = options.maxAttempts ?? 10;
  const delayMs = options.delayMs ?? 1000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error(`maxAttempts must be a positive integer, got ${maxAttempts}`);
  }
  if (!Number.isFinite(delayMs) || delayMs < 0) {
    throw new Error(`delayMs must be a non-negative number, got ${delayMs}`);
  }

  let lastStep: ReleaseStep | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    lastStep = await check();
    if (accepted.includes(lastStep)) {
      return lastStep;
    }
    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }

  throw new Error(
    `Timed out waiting for release step ${accepted.join(' or ')} after ${maxAttempts} attempt(s); last observed step: ${lastStep ?? 'none'}`,
  );
}

export function validateRepository(repo: string | undefined): string {
  if (!repo || !REPOSITORY_RE.test(repo)) {
    throw new Error(`Invalid or missing GITHUB_REPOSITORY: ${repo ?? '(unset)'}`);
  }
  const [, name] = repo.split('/');
  if (name === '.' || name === '..') {
    throw new Error(`Invalid GITHUB_REPOSITORY name: ${repo}`);
  }
  return repo;
}

export function validatePublishEnv(env: NodeJS.ProcessEnv, headSha: string): PublishContext {
  if (env.GITHUB_REF !== 'refs/heads/main') {
    throw new Error(`Refusing to publish: GITHUB_REF must be "refs/heads/main", got "${env.GITHUB_REF ?? ''}"`);
  }
  if (env.GITHUB_REF_PROTECTED !== 'true') {
    throw new Error(
      `Refusing to publish: GITHUB_REF_PROTECTED must be "true", got "${env.GITHUB_REF_PROTECTED ?? ''}"`,
    );
  }
  if (env.GITHUB_EVENT_NAME !== 'push' && env.GITHUB_EVENT_NAME !== 'workflow_dispatch') {
    throw new Error(
      `Refusing to publish: GITHUB_EVENT_NAME must be "push" or "workflow_dispatch", got "${env.GITHUB_EVENT_NAME ?? ''}"`,
    );
  }

  const repository = validateRepository(env.GITHUB_REPOSITORY);
  const sha = env.GITHUB_SHA ?? '';
  if (!SHA_RE.test(sha)) {
    throw new Error(`Refusing to publish: invalid GITHUB_SHA "${sha}"`);
  }

  const trimmedHead = headSha.trim();
  if (!SHA_RE.test(trimmedHead) || sha !== trimmedHead) {
    throw new Error(`Refusing to publish: GITHUB_SHA (${sha}) does not match git HEAD (${trimmedHead})`);
  }

  return {
    repository,
    sha,
    eventName: env.GITHUB_EVENT_NAME,
  };
}

interface PackageManifest {
  name: string;
  version: string;
  private: boolean;
}

function readPackageManifest(cwd: string): PackageManifest {
  const raw: unknown = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  if (typeof raw !== 'object' || raw === null) {
    throw new Error('package.json must contain a JSON object');
  }
  const record = raw as Record<string, unknown>;
  const name = typeof record.name === 'string' ? record.name : '';
  const version = typeof record.version === 'string' ? record.version : '';
  const isPrivate = record.private === true;
  return { name, version, private: isPrivate };
}

function readChangelog(cwd: string): string {
  try {
    return readFileSync(join(cwd, 'CHANGELOG.md'), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return '';
    }
    throw error;
  }
}

function ghApiJson<T>(
  endpoint: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; paginate?: boolean } = {},
): T {
  const args = ['api'];
  if (options.method === 'POST') {
    args.push('--method', 'POST', endpoint, '--input', '-');
    const output = execFileSync('gh', args, {
      encoding: 'utf8',
      input: JSON.stringify(options.body),
    });
    return JSON.parse(output) as T;
  }

  if (options.paginate) {
    args.push('--paginate', '--slurp');
  }
  args.push(endpoint);
  const output = execFileSync('gh', args, { encoding: 'utf8' });
  return JSON.parse(output) as T;
}

function fetchMatchingRefsViaGh(repository: string, refPrefix: string): GitRef[] {
  return ghApiJson<GitRef[]>(`repos/${repository}/git/matching-refs/${refPrefix}`);
}

function fetchTagRefsViaGit(tag: string, cwd: string): GitRef[] {
  const output = execFileSync('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], {
    cwd,
    encoding: 'utf8',
  });
  const refs: GitRef[] = [];
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    const [sha, ref] = trimmed.split('\t');
    if (sha && ref === `refs/tags/${tag}` && SHA_RE.test(sha)) {
      refs.push({ ref, object: { type: 'commit', sha } });
    }
  }
  return refs;
}

function writeGitHubOutput(outputPath: string | undefined, values: Record<string, string>): void {
  if (!outputPath) {
    return;
  }
  const lines: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new Error(`Refusing to write multiline GITHUB_OUTPUT value for "${key}"`);
    }
    lines.push(`${key}=${value}\n`);
  }
  appendFileSync(outputPath, lines.join(''), 'utf8');
}

function runDetect(cwd: string, env: NodeJS.ProcessEnv): void {
  const manifest = readPackageManifest(cwd);
  const safeVersion = isStableVersion(manifest.version) ? manifest.version : '';

  if (manifest.private || manifest.name !== 'code-inventory') {
    const reason = `Package "${manifest.name}" is private or does not match "code-inventory"`;
    writeGitHubOutput(env.GITHUB_OUTPUT, { 'should-release': 'false', version: safeVersion });
    process.stdout.write(`Release detect: should-release=false (version=${safeVersion}, reason=${reason})\n`);
    return;
  }

  const changelog = readChangelog(cwd);
  const pendingChangesets = hasPendingChangesets(join(cwd, '.changeset'));
  const force = env.GITHUB_EVENT_NAME === 'workflow_dispatch';

  let refs: GitRef[] = [];
  if (isStableVersion(manifest.version) && !pendingChangesets) {
    const tag = `v${manifest.version}`;
    if (env.GITHUB_REPOSITORY) {
      const repository = validateRepository(env.GITHUB_REPOSITORY);
      refs = fetchMatchingRefsViaGh(repository, `tags/${tag}`);
    } else {
      refs = fetchTagRefsViaGit(tag, cwd);
    }
  }

  const decision = shouldRelease({
    version: manifest.version,
    changelog,
    pendingChangesets,
    refs,
    force,
  });

  writeGitHubOutput(env.GITHUB_OUTPUT, {
    'should-release': decision.shouldRelease ? 'true' : 'false',
    version: safeVersion,
  });
  process.stdout.write(
    `Release detect: should-release=${decision.shouldRelease} (version=${safeVersion}, reason=${decision.reason})\n`,
  );
}

async function runPublish(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const context = validatePublishEnv(env, headSha);

  const manifest = readPackageManifest(cwd);
  if (manifest.private || manifest.name !== 'code-inventory') {
    throw new Error(`Refusing to publish package "${manifest.name}" (private=${manifest.private})`);
  }
  if (!isStableVersion(manifest.version)) {
    throw new Error(`Refusing to publish non-stable version "${manifest.version}"`);
  }
  if (hasPendingChangesets(join(cwd, '.changeset'))) {
    throw new Error('Refusing to publish while pending changesets exist in .changeset/');
  }

  const changelog = readChangelog(cwd);
  const body = releaseNotes(manifest.version, changelog);
  const tag = `v${manifest.version}`;

  const readCurrentStep = (): ReleaseStep => {
    const mainRefs = fetchMatchingRefsViaGh(context.repository, 'heads/main').filter(
      (ref) => ref.ref === 'refs/heads/main',
    );
    const rawTagRefs = fetchMatchingRefsViaGh(context.repository, `tags/${tag}`).filter(
      (ref) => ref.ref === `refs/tags/${tag}`,
    );
    const peeledTagRefs = rawTagRefs.map((ref) =>
      peelRef(ref, (tagSha) => ghApiJson<GitTagObject>(`repos/${context.repository}/git/tags/${tagSha}`)),
    );
    const releasePages = ghApiJson<GitHubRelease[][]>(`repos/${context.repository}/releases?per_page=100`, {
      paginate: true,
    });
    const releases = releasePages.flat();
    return nextStep(context.sha, tag, body, [...mainRefs, ...peeledTagRefs], releases);
  };

  let step = readCurrentStep();
  process.stdout.write(`Release publish (${tag} @ ${context.sha}): initial step=${step}\n`);

  if (step === 'create-tag') {
    ghApiJson(`repos/${context.repository}/git/refs`, {
      method: 'POST',
      body: {
        ref: `refs/tags/${tag}`,
        sha: context.sha,
      },
    });
    process.stdout.write(`Created immutable tag refs/tags/${tag} -> ${context.sha}\n`);
    step = await waitForStep(['create-release', 'done'], readCurrentStep);
  }

  if (step === 'create-release') {
    ghApiJson(`repos/${context.repository}/releases`, {
      method: 'POST',
      body: {
        tag_name: tag,
        target_commitish: context.sha,
        name: tag,
        body,
        draft: false,
        prerelease: false,
        generate_release_notes: false,
      },
    });
    process.stdout.write(`Created GitHub Release ${tag}\n`);
    step = await waitForStep('done', readCurrentStep);
  }

  process.stdout.write(`Release publish complete for ${tag} (step=${step})\n`);
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || (args[0] !== '--detect' && args[0] !== '--publish')) {
    process.stderr.write('Usage: node scripts/release.ts <--detect | --publish>\n');
    process.exitCode = 1;
    return;
  }

  const cwd = process.cwd();
  if (args[0] === '--detect') {
    runDetect(cwd, process.env);
  } else {
    await runPublish(cwd, process.env);
  }
}

if (isExecutedDirectly()) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
