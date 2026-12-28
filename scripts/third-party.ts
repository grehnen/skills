#!/usr/bin/env bun
// Manages the copies of other people's skills in third-party/<group>/skills/.
//
//   bun run third-party add <owner/repo>[@commit] <group> <skill...>   copy skills into a group
//   bun run third-party remove <skill...>                              remove copies and their patches
//   bun run third-party patch                                          save local edits as patches
//   bun run third-party update                                         update all copies, keeping patches
//
// third-party/lock.json records where each copy came from. A copy always equals the upstream
// folder at its pinned commit plus patches/<skill>.patch, if there is one.

import { $ } from 'bun';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

type Skill = { group: string; repo: string; path: string; commit: string };
type Plugin = { name: string; source: string; description: string; skills?: string[] };
type Lock = { skills: Record<string, Skill> };

const ROOT = join(import.meta.dir, '..');
const LOCK = join(ROOT, 'third-party/lock.json');
const MARKETPLACE = join(ROOT, '.claude-plugin/marketplace.json');
const NAME = /^[a-z0-9][a-z0-9-]*$/;

const copyDir = (name: string, skill: Skill) => join(ROOT, 'third-party', skill.group, 'skills', name);
const patchFile = (name: string) => join(ROOT, 'patches', `${name}.patch`);
const writeJson = (path: string, value: unknown) =>
  Bun.write(path, JSON.stringify(value, null, 2) + '\n');

async function readLock(): Promise<Lock> {
  return existsSync(LOCK) ? Bun.file(LOCK).json() : { skills: {} };
}

async function writeLock(lock: Lock) {
  const skills = Object.fromEntries(
    Object.entries(lock.skills).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  await writeJson(LOCK, { skills });
  await syncMarketplace(skills);
}

// Each group is a plugin. Claude Code finds the skills by itself, but the skills CLI only groups
// the ones a plugin lists.
async function syncMarketplace(skills: Lock['skills']) {
  const marketplace = (await Bun.file(MARKETPLACE).json()) as { plugins: Plugin[] };
  const groups = new Set(Object.values(skills).map((skill) => skill.group));
  marketplace.plugins = marketplace.plugins.filter(
    (plugin) => !plugin.source.startsWith('./third-party/') || groups.has(plugin.name),
  );
  for (const group of groups) {
    let plugin = marketplace.plugins.find((plugin) => plugin.name === group);
    if (!plugin) {
      plugin = {
        name: group,
        source: `./third-party/${group}`,
        description: `Third-party skills: ${group}.`,
      };
      marketplace.plugins.push(plugin);
      console.log(`Added the ${group} plugin to marketplace.json. Edit its description there.`);
    }
    plugin.skills = Object.keys(skills)
      .filter((name) => skills[name]!.group === group)
      .map((name) => `./skills/${name}`);
  }
  await writeJson(MARKETPLACE, marketplace);
}

const temp = await mkdtemp(join(tmpdir(), 'third-party-'));
const checkouts = new Map<string, Promise<string>>();

// Check out a repo at one commit, once per run.
function checkout(repo: string, commit: string): Promise<string> {
  const key = `${repo}@${commit}`;
  let result = checkouts.get(key);
  if (!result) {
    result = (async () => {
      const dir = join(temp, 'repos', key.replaceAll('/', '-'));
      await mkdir(dir, { recursive: true });
      // Keep the exact bytes, whatever the user's or the upstream repo's line ending settings.
      await $`git init -q && git config core.autocrlf false`.cwd(dir).quiet();
      await $`git fetch -q --depth 1 https://github.com/${repo}.git ${commit}`.cwd(dir).quiet();
      await $`git checkout -q FETCH_HEAD`.cwd(dir).quiet();
      return dir;
    })();
    checkouts.set(key, result);
  }
  return result;
}

async function latestCommit(repo: string): Promise<string> {
  const output = await $`git ls-remote https://github.com/${repo}.git HEAD`.text();
  const commit = output.split(/\s/)[0];
  if (!commit) throw new Error(`${repo}: no HEAD commit found`);
  return commit;
}

// Returns the diff from one folder to another, empty when they are equal.
async function diff(from: string, to: string): Promise<Buffer> {
  const dir = await mkdtemp(join(temp, 'diff-'));
  await cp(from, join(dir, 'a'), { recursive: true });
  await cp(to, join(dir, 'b'), { recursive: true });
  const result =
    await $`git -c core.autocrlf=false diff --no-index --no-prefix --no-ext-diff --no-textconv --no-color --no-renames --full-index --binary a b`
      .cwd(dir)
      .nothrow()
      .quiet();
  if (result.exitCode > 1) throw new Error(`git diff failed: ${result.stderr}`);
  return result.stdout;
}

// Builds upstream + patch in a temporary folder. Returns undefined when the patch conflicts.
// The patch was made against `base`, so git can do a three-way merge when `upstream` is newer.
async function build(name: string, base: string, upstream = base): Promise<string | undefined> {
  const dir = join(await mkdtemp(join(temp, 'build-')), name);
  if (existsSync(patchFile(name))) {
    await cp(base, dir, { recursive: true });
    await $`git init -q && git config core.autocrlf false && git add -A -f`.cwd(dir).quiet();
    for (const file of await readdir(dir)) {
      if (file !== '.git') await rm(join(dir, file), { recursive: true });
    }
    await cp(upstream, dir, { recursive: true });
    await $`git add -A -f`.cwd(dir).quiet();
    const result = await $`git apply -p1 --3way --whitespace=nowarn ${patchFile(name)}`
      .cwd(dir)
      .nothrow()
      .quiet();
    if (result.exitCode !== 0) return undefined;
    await rm(join(dir, '.git'), { recursive: true });
  } else {
    await cp(upstream, dir, { recursive: true });
  }
  return dir;
}

async function savePatch(name: string, upstream: string, copy: string): Promise<boolean> {
  const patch = await diff(upstream, copy);
  if (patch.length > 0) await Bun.write(patchFile(name), patch);
  else await rm(patchFile(name), { force: true });
  return patch.length > 0;
}

async function replaceDir(from: string, to: string) {
  await rm(to, { recursive: true, force: true });
  await cp(from, to, { recursive: true });
}

const licenseFile = (repo: string, group: string) =>
  join(ROOT, 'third-party', group, 'licenses', `${repo.replace('/', '-')}.txt`);

// Copies must carry their license. Repo-wide ones go next to the group's skills, so they ship with the plugin.
async function copyLicense(repo: string, repoDir: string, group: string, skillDirs: string[]) {
  const isLicense = (file: string) => /^(license|licence|copying)/i.test(file);
  const license = (await readdir(repoDir)).find(isLicense);
  if (license) {
    const target = licenseFile(repo, group);
    await mkdir(dirname(target), { recursive: true });
    await cp(join(repoDir, license), target);
    return;
  }
  for (const dir of skillDirs) {
    if (!(await readdir(dir)).some(isLicense)) {
      throw new Error(`${repo} has no license for ${basename(dir)}, so it can't be copied here`);
    }
  }
}

async function add(spec: string, group: string, names: string[]) {
  const [repo, ref] = spec.split('@') as [string, string | undefined];
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Not an owner/repo: ${repo}`);
  if (ref && !/^[0-9a-f]{40}$/.test(ref)) throw new Error(`Not a full commit SHA: ${ref}`);
  for (const name of [group, ...names]) if (!NAME.test(name)) throw new Error(`Invalid name: ${name}`);

  const lock = await readLock();
  const commit = ref ?? (await latestCommit(repo));
  const repoDir = await checkout(repo, commit);
  const files = (await $`git ls-files`.cwd(repoDir).text()).split('\n');

  const added = names.map((name) => {
    if (lock.skills[name] || existsSync(join(ROOT, 'skills', name))) {
      throw new Error(`There is already a skill named ${name}`);
    }
    const paths = files.filter((file) => file.endsWith(`/${name}/SKILL.md`)).map(dirname);
    if (paths.length !== 1) {
      throw new Error(`${repo} has ${paths.length} skills named ${name}: ${paths.join(', ')}`);
    }
    return { name, skill: { group, repo, path: paths[0]!, commit } };
  });
  await copyLicense(repo, repoDir, group, added.map(({ skill }) => join(repoDir, skill.path)));

  for (const { name, skill } of added) {
    await replaceDir(join(repoDir, skill.path), copyDir(name, skill));
    lock.skills[name] = skill;
    console.log(`Added ${name} to ${group}`);
  }
  await writeLock(lock);
}

async function remove(names: string[]) {
  const lock = await readLock();
  const unknown = names.filter((name) => !Object.hasOwn(lock.skills, name));
  if (unknown.length > 0) throw new Error(`Not a third-party skill: ${unknown.join(', ')}`);

  for (const name of new Set(names)) {
    const skill = lock.skills[name]!;
    await rm(copyDir(name, skill), { recursive: true, force: true });
    await rm(patchFile(name), { force: true });
    delete lock.skills[name];

    const group = Object.values(lock.skills).filter((other) => other.group === skill.group);
    if (group.length === 0) {
      await rm(join(ROOT, 'third-party', skill.group), { recursive: true, force: true });
    } else if (!group.some((other) => other.repo === skill.repo)) {
      await rm(licenseFile(skill.repo, skill.group), { force: true });
    }
    console.log(`Removed ${name} from ${skill.group}`);
  }
  await writeLock(lock);
}

async function patch() {
  const lock = await readLock();
  await Promise.all(
    Object.entries(lock.skills).map(async ([name, skill]) => {
      const upstream = join(await checkout(skill.repo, skill.commit), skill.path);
      if (await savePatch(name, upstream, copyDir(name, skill))) console.log(`Patched: ${name}`);
    }),
  );
  await writeLock(lock);
}

async function update() {
  const lock = await readLock();
  const entries = Object.entries(lock.skills);
  const latest = new Map<string, string>();
  await Promise.all(
    [...new Set(entries.map(([, skill]) => skill.repo))].map(async (repo) => {
      latest.set(repo, await latestCommit(repo));
    }),
  );

  const plans = await Promise.all(
    entries.map(async ([name, skill]) => {
      const commit = latest.get(skill.repo)!;
      const current = join(await checkout(skill.repo, skill.commit), skill.path);
      const repoDir = await checkout(skill.repo, commit);
      const next = join(repoDir, skill.path);
      const expected = await build(name, current);
      const unsaved = !expected || (await diff(expected, copyDir(name, skill))).length > 0;
      const removed = !existsSync(join(next, 'SKILL.md'));
      const changed = !removed && (await diff(current, next)).length > 0;
      const built = changed ? await build(name, current, next) : undefined;
      return { name, skill, commit, repoDir, next, unsaved, removed, changed, built };
    }),
  );

  // Checked before anything is written, so an update never overwrites edits.
  const unsaved = plans.filter((plan) => plan.unsaved).map((plan) => plan.name);
  if (unsaved.length > 0) {
    throw new Error(`Unsaved edits in ${unsaved.join(', ')}. Run "bun run third-party patch" first.`);
  }

  const updated: string[] = [];
  const kept: string[] = [];
  for (const { name, skill, commit, repoDir, next, removed, changed, built } of plans) {
    const compare = `https://github.com/${skill.repo}/compare/${skill.commit}...${commit}`;
    if (removed) {
      kept.push(`- \`${name}\`: no longer at \`${skill.path}\` in ${skill.repo}`);
    } else if (changed && !built) {
      kept.push(`- \`${name}\`: the patch conflicts with the [new version](${compare})`);
    } else if (changed && built) {
      await copyLicense(skill.repo, repoDir, skill.group, [next]);
      await replaceDir(built, copyDir(name, skill));
      const patched = await savePatch(name, next, built);
      lock.skills[name] = { ...skill, commit };
      updated.push(`- \`${name}\`${patched ? ' (patched)' : ''}: [upstream changes](${compare})`);
    }
  }
  await writeLock(lock);

  const sections = [
    updated.length > 0 && `## Updated\n\n${updated.join('\n')}`,
    kept.length > 0 && `## Kept at the old version\n\n${kept.join('\n')}`,
  ].filter(Boolean);
  const summary = sections.join('\n\n') || 'Everything is up to date.';
  console.log(summary);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `kept=${kept.length}\nsummary<<END_OF_SUMMARY\n${summary}\nEND_OF_SUMMARY\n`,
    );
  }
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'add' && args.length >= 3) await add(args[0]!, args[1]!, args.slice(2));
  else if (command === 'remove' && args.length >= 1) await remove(args);
  else if (command === 'patch' && args.length === 0) await patch();
  else if (command === 'update' && args.length === 0) await update();
  else throw new Error('Usage: bun run third-party add <owner/repo>[@commit] <group> <skill...> | remove <skill...> | patch | update');
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await rm(temp, { recursive: true, force: true });
}
