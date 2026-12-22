import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createScanner, findings, reachability, scan, type Inventory } from '../src/index.ts';
import { blockingDiagnostics } from '../src/diagnostics.ts';

const config = '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","strict":true,"types":[]}}';

function write(root: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'inventory-resolution-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  write(root, { 'tsconfig.json': config, ...files });
  return root;
}

const scanFiles = (files: Record<string, string>) => scan(project(files));

/** List references as `kind target@line <- line`, with `?` for possible ones. */
function uses(inventory: Inventory, ...names: string[]): string[] {
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol]));
  const line = (id: string) => byId.get(id)!.location.line;
  const sorted = inventory.references.toSorted(
    (a, b) =>
      a.location.file.localeCompare(b.location.file) ||
      a.location.start - b.location.start ||
      line(a.targetId) - line(b.targetId),
  );
  return sorted.flatMap((reference) => {
    const target = byId.get(reference.targetId)!;
    if (!names.includes(target.name)) return [];
    const mark = reference.dispatch ? '?' : '';
    return `${reference.kind}${mark} ${target.kind} ${target.name}@${target.location.line} <- ${reference.location.line}`;
  });
}

const findingNames = (inventory: Inventory) => {
  const byId = new Map(inventory.symbols.map((symbol) => [symbol.id, symbol.name]));
  return findings(inventory).map((finding) => byId.get(finding.symbolId));
};

const codes = (inventory: Inventory) => inventory.diagnostics.map((diagnostic) => diagnostic.code);

it('links an interface to implementations below an abstract class and in a base class', () => {
  const inventory = scanFiles({
    'a.ts': `interface Store { load(): void }
abstract class Base implements Store { abstract load(): void }
class Disk extends Base { load() {} }
class Shared { load() {} }
class Cache extends Shared implements Store {}
export function run(store: Store) { store.load(); }
export const all = [Disk, Cache];
`,
  });
  expect(uses(inventory, 'load')).toEqual(['call? method load@3 <- 6', 'call? method load@4 <- 6']);
});

it('matches an object only to the parts of a union that it can be', () => {
  const inventory = scanFiles({
    'a.ts': `interface Plugin { run(): void }
class App { port = 1; run() {} }
export async function make(): Promise<Plugin> { return { run() {} }; }
export const off: Plugin | App | false = { run() {} };
export function plugins(plugin: Plugin) { plugin.run(); }
export function apps(app: App) { app.run(); }
`,
  });
  expect(uses(inventory, 'run')).toEqual([
    'call? method run@3 <- 5',
    'call? method run@4 <- 5',
    'call method run@2 <- 6',
  ]);
});

it("links calls to implementations in another package and through the project's own .d.ts files", () => {
  const composite = (references: string) =>
    `{"compilerOptions":{"composite":true,"module":"ESNext","moduleResolution":"Bundler","types":[],"paths":{"@m/core":["../core/index.ts"]}},"include":["*.ts"]${references ? ',"references":[{"path":"../core"}]' : ''}}`;
  const inventory = scanFiles({
    'tsconfig.json': '{"files":[],"references":[{"path":"core"},{"path":"db"}]}',
    'core/tsconfig.json': composite(''),
    'core/index.ts': `export interface Store { load(): void }
export abstract class Job { abstract work(): void; start() { this.work(); } }
export function run(store: Store) { store.load(); }
`,
    'db/tsconfig.json': composite('../'),
    'db/index.ts': `import { Job, type Store } from '@m/core';
export class Db implements Store { load() {} }
export class Sync extends Job { work() {} }
`,
  });
  expect(inventory.diagnostics).toEqual([]);
  expect(uses(inventory, 'load', 'work')).toEqual(['call? method work@3 <- 2', 'call? method load@2 <- 3']);

  const declared = scanFiles({
    'types.d.ts': 'interface Store { load(): void }\n',
    'a.ts': 'export class Db implements Store { load() {} }\nexport const run = (store: Store) => store.load();\n',
  });
  expect(uses(declared, 'load')).toEqual(['call? method load@1 <- 2']);
  expect(findingNames(declared)).not.toContain('load');
});

it('records private members that are read, written or passed along', () => {
  const inventory = scanFiles({
    'a.ts': `export class Box {
  get #size() { return 1; }
  set #size(value: number) {}
  #label = () => 'a';
  read() { return this.#size; }
  write() { this.#size = 2; }
  pass() { return [1].map(this.#label); }
  has(value: object) { return #label in value; }
}
`,
  });
  expect(uses(inventory, '#size', '#label')).toEqual([
    'call method #size@2 <- 5',
    'call method #size@3 <- 6',
    'read function #label@4 <- 7',
  ]);
});

it('keeps a value apart from a type with the same name', () => {
  const inventory = scanFiles({
    'a.ts': `declare function schema<T>(value: T): { parse(): T };
export const User = schema({ name: '' });
export type User = ReturnType<typeof User.parse>;
const make = () => 1;
export const Made = make;
export type Made = number;
export const Tag: unique symbol = Symbol();
export type Tag<T> = { [Tag]: T };
`,
    'b.ts': `import { User, Made, type Tag } from './a';
const user: User = User.parse();
Made();
export const made: Made = 1;
export let tag: Tag<typeof user>;
`,
  });
  expect(uses(inventory, 'User')).toEqual([
    'type variable User@2 <- 3',
    'import variable User@2 <- 1',
    'import type User@3 <- 1',
    'type type User@3 <- 2',
    'read variable User@2 <- 2',
  ]);
  expect(uses(inventory, 'make', 'Made')).toEqual([
    'read function make@4 <- 5',
    'import function make@4 <- 1',
    'import type Made@6 <- 1',
    'call function make@4 <- 3',
    'type type Made@6 <- 4',
  ]);
  expect(uses(inventory, 'Tag')).toContain('type variable Tag@7 <- 8');
  expect(findingNames(inventory)).not.toContain('User');
});

it('credits a class, not the interface that extends it, and counts both as used', () => {
  const inventory = scanFiles({
    'core.ts': 'export class Editor { constructor() {} run() {} }\n',
    'plugin.ts': "export {};\ndeclare module './core' { interface Editor { bold(): void } }\n",
    'use.ts': "import { Editor } from './core';\nnew Editor().run();\n",
  });
  expect(uses(inventory, 'Editor', 'constructor').filter((use) => !use.startsWith('import'))).toEqual([
    'construct class Editor@1 <- 2',
    'construct constructor constructor@1 <- 2',
    'type interface Editor@2 <- 2',
  ]);
  expect(findingNames(inventory)).not.toContain('Editor');
});

it('treats properties and bindings that are assigned again as possible targets', () => {
  const inventory = scanFiles({
    'job.ts': `const noop = () => {};
export class Job {
  onDone = noop;
  onFail = () => {};
  onClick = () => {};
  constructor() { this.onClick = this.onClick.bind(this); }
  listen(done: () => void) { this.onDone = done; }
  finish() { this.onDone(); this.onFail(); this.onClick(); }
}
let load = () => {};
({ load } = { load: noop });
load();
let Kind = class {};
Kind = class {};
new Kind();
`,
    'job.test.ts': "import { Job } from './job';\nconst job = new Job();\njob.onFail = () => {};\njob.finish();\n",
  });
  const calls = uses(inventory, 'noop', 'onFail', 'onClick', 'load', 'Kind').filter((use) => /^c/.test(use));
  expect(calls).toEqual([
    'call? function noop@1 <- 8',
    'call function onFail@4 <- 8',
    'call function onClick@5 <- 8',
    'call? function load@10 <- 12',
    'construct? class Kind@13 <- 15',
  ]);
  // `onDone`, `load` and `Kind` can also hold something else.
  expect(codes(inventory).filter((code) => code === 'unresolved-call')).toHaveLength(3);
});

it('limits the possible references of one interface member and says where it stopped', () => {
  const count = 150;
  const each = (line: (i: number) => string) => Array.from({ length: count }, (_, i) => line(i)).join('\n');
  const inventory = scanFiles({
    'a.ts': `interface Closable { close(): void }
interface Late { close(): void }
export class Both implements Closable, Late { close() {} }
${each((i) => `export class Item${i} implements Closable { close() {} }`)}
${each((i) => `export const use${i} = (item: Closable) => item.close();`)}
export class Last implements Late { close() {} }
export const late = (item: Late) => item.close();
`,
  });
  const perCall = new Map<number, number>();
  for (const { dispatch, location } of inventory.references) {
    if (dispatch) perCall.set(location.start, (perCall.get(location.start) ?? 0) + 1);
  }
  // Every call either lists all implementations or is reported.
  const full = Math.floor(20_000 / (count + 1));
  expect([...perCall.values()]).toEqual([...Array<number>(full).fill(count + 1), 2]);
  expect(codes(inventory)).toEqual(Array(count - full).fill('dispatch-limit'));
  expect(findingNames(inventory)).not.toContain('close');
  expect(blockingDiagnostics(inventory.diagnostics)).toEqual([]);
});

it('leaves members that JavaScript calls out of the findings', () => {
  const inventory = scanFiles({
    'a.ts': `class Money { toString() { return ''; } static [Symbol.hasInstance]() { return true; } other() {} }
const box = { toJSON: () => 1, 'valueOf'() { return 1; } };
const toString = () => '';
export const all = [Money, box];
`,
  });
  expect(findingNames(inventory).sort()).toEqual(['all', 'other', 'toString']);
  expect(inventory.symbols.find((symbol) => symbol.name === 'toString')?.externalContract).toBe(true);
});

it('lets outside code call every callable member of an entry file’s exports', () => {
  const inventory = scanFiles({
    'a.ts': `export class App { get = () => 1; post() {} #hidden = () => 2; }
export const api = { list: () => 1, remove() {} };
`,
  });
  const report = reachability(inventory, ['a.ts'], { entryExports: true });
  const status = (state: string) =>
    report.declarations.filter((item) => item.status === state).map((item) => item.name);
  expect(status('reachable').sort()).toEqual(['App', 'get', 'list', 'post', 'remove']);
  expect(status('no-known-path')).toEqual(['#hidden']);
});

it('says nothing about super() when the base class has no constructor', () => {
  const inventory = scanFiles({
    'a.ts': 'class Base {}\nclass Sub extends Base { constructor() { super(); } }\nnew Sub();\n',
  });
  expect(inventory.completeness).toBe('complete');
});

it('scans code that nests deeper than the call stack', () => {
  const inventory = scanFiles({
    'a.ts': `const f = () => 1;\nexport const text = ${"'x' + ".repeat(6000)}f();\n`,
  });
  expect(uses(inventory, 'f')).toEqual(['call function f@1 <- 2']);
});

it('keeps scanning after one update replaces a project', () => {
  const part = (name: string) => ({
    [`${name}/tsconfig.json`]: '{"compilerOptions":{"composite":true,"types":[]},"include":["*.ts"]}',
    [`${name}/index.ts`]: `export const ${name} = () => 1;\n`,
  });
  const solution = (...names: string[]) => JSON.stringify({ files: [], references: names.map((path) => ({ path })) });
  const root = project({ 'tsconfig.json': solution('a', 'b'), ...part('a'), ...part('b'), ...part('c') });
  const scanner = createScanner(root);
  onTestFinished(() => scanner.close());
  const names = () => scanner.scan().symbols.map((symbol) => symbol.name);
  expect(names()).toEqual(['a', 'b']);
  write(root, { 'tsconfig.json': solution('b', 'c') });
  expect(names()).toEqual(['b', 'c']);
  expect(scanner.scan().snapshotId).toBe(scan(root).snapshotId);
});

it('links an object to each part of a union it fits, even when it has more properties', () => {
  const inventory = scanFiles({
    'a.ts': `interface Listener { handle(): void }
interface Once { handle(): void; once: boolean }
export const first: Listener | Once = { handle() {}, once: true };
export const fire = (listener: Listener) => listener.handle();
`,
  });
  expect(uses(inventory, 'handle')).toEqual(['call? method handle@3 <- 4']);
});

it('links an implementation to every interface that a combined interface extends', () => {
  const inventory = scanFiles({
    'a.ts': `interface Readable { close(): void }
interface Writable { close(): void }
interface Duplex extends Readable, Writable {}
export class Socket implements Duplex { close() {} }
export const end = (stream: Writable) => stream.close();
`,
  });
  expect(uses(inventory, 'close')).toEqual(['call? method close@4 <- 5']);
});

it('finds the interface behind literals that go through generic calls', () => {
  const inventory = scanFiles({
    'a.ts': `interface Step { setup(): void }
declare function defineStep<T extends Step>(step: T): T;
declare function defineAll<T extends Record<string, Step>>(steps: T): T;
export const one = defineStep({ setup() {} });
export const all = defineAll({ home: { setup() {} } });
export const mapped: Step[] = ['a'].map(() => ({ setup() {} }));
export const later: Promise<Step> = Promise.resolve({ setup() {} });
export const install = (step: Step) => step.setup();
`,
  });
  expect(uses(inventory, 'setup')).toEqual([4, 5, 6, 7].map((line) => `call? method setup@${line} <- 8`));
});

it('follows static overrides, unless the call names the class', () => {
  const inventory = scanFiles({
    'a.ts': `export class Model { static create() { this.setup(); } static setup() {} }
export class User extends Model { static override setup() {} }
Model.setup();
User.setup();
`,
  });
  expect(uses(inventory, 'setup')).toEqual([
    'call method setup@1 <- 1',
    'call? method setup@2 <- 1',
    'call method setup@1 <- 3',
    'call method setup@2 <- 4',
  ]);
});

it('follows inherited implementations of unnamed classes and of classes merged with an interface', () => {
  const inventory = scanFiles({
    'a.ts': `interface Store { load(): void }
class Shared { load() {} }
export default class extends Shared implements Store {}
export class Db { load() {} }
export interface Db extends Store {}
export const run = (store: Store) => store.load();
`,
  });
  expect(uses(inventory, 'load')).toEqual(['call? method load@2 <- 6', 'call? method load@4 <- 6']);
});

it('shares outside callers and augmentations between projects', () => {
  const composite = (references: string) =>
    `{"compilerOptions":{"composite":true,"module":"ESNext","moduleResolution":"Bundler","lib":["ESNext"],"types":[]},"include":["*.ts"]${references}}`;
  const inventory = scanFiles({
    'tsconfig.json': '{"files":[],"references":[{"path":"a"},{"path":"b"}]}',
    'a/tsconfig.json': composite(''),
    'a/index.ts': `export class Base { get(target: object, key: PropertyKey) { return 1; } }
export interface Vars { a: 1 }
export interface Vars { b: 1 }
export const read = (vars: Vars) => vars;
`,
    'b/tsconfig.json': composite(',"references":[{"path":"../a"}]'),
    'b/index.ts': `import { Base } from '../a/index';
declare module '../a/index' { interface Vars { user: string } }
export class Handler extends Base implements ProxyHandler<object> {}
`,
  });
  expect(inventory.diagnostics).toEqual([]);
  expect(inventory.symbols.find((symbol) => symbol.name === 'get')?.externalContract).toBe(true);
  expect(uses(inventory, 'Vars')).toEqual([
    'type interface Vars@2 <- 4',
    'type interface Vars@2 <- 4',
    'type interface Vars@3 <- 4',
  ]);
  expect(findingNames(inventory)).not.toContain('Vars');
});

it('counts a class component in JSX like one created with new', () => {
  const inventory = scanFiles({
    'tsconfig.json': config.replace('"types":[]', '"types":[],"jsx":"preserve"'),
    'a.tsx': `declare namespace JSX { interface Element {} interface ElementClass { render(): unknown } }
class Panel { constructor(props: {}) {} render() { return null; } }
interface Panel { extra?: number }
export const view = () => <Panel></Panel>;
`,
  });
  expect(findingNames(inventory)).not.toContain('Panel');
  expect(findingNames(inventory)).not.toContain('constructor');
});

it('credits a namespace next to the class, function or type it merges with', () => {
  const inventory = scanFiles({
    'a.ts': `export interface Shape { a: 1 }
export namespace Shape { export const make = () => 1; }
export let shape: Shape;
Shape.make();
const impl = () => 1;
export const parse = impl;
export namespace parse { export type Options = 1 }
parse();
export let options: parse.Options;
`,
  });
  expect(uses(inventory, 'Shape')).toEqual(['type interface Shape@1 <- 3', 'read namespace Shape@2 <- 4']);
  expect(uses(inventory, 'parse', 'impl')).toEqual([
    'read function impl@5 <- 6',
    'call function impl@5 <- 8',
    'type namespace parse@7 <- 9',
  ]);
});

it('credits types only for type uses, in JSDoc and typeof import too', () => {
  const typedef = scanFiles({
    'tsconfig.json': config.replace('"types":[]', '"types":[],"allowJs":true'),
    'a.js': `/** @typedef {{ a: number }} Conf */
export const Conf = { make() { return 1; } };
/** @param {Conf} conf */
export const read = (conf) => conf.a;
`,
  });
  expect(uses(typedef, 'Conf')).toEqual(['type type Conf@1 <- 3']);

  const inventory = scanFiles({
    'a.ts': 'export const Config = { load() {} };\nexport type Config = { a: 1 };\n',
    'b.ts': "export type Loaded = typeof import('./a').Config;\n",
    'c.ts': `declare function make(): { useStore(): void };
export const { useStore } = make();
export type useStore = 1;
useStore();
`,
  });
  expect(uses(inventory, 'Config')).toEqual(['type variable Config@1 <- 1']);
  expect(uses(inventory, 'useStore')).toEqual([]);
  expect(codes(inventory)).toContain('unresolved-call');
});

it('is certain only when nothing else can run', () => {
  const inventory = scanFiles({
    'a.ts': `interface Store { load(): void }
class Memory { load() {} }
export const open = (store: Memory | Store) => store.load();
const other = () => 2;
const api = { save: () => 1, send() {} };
api.save = api.send = other;
const save = api.save;
save();
api.send();
class Base { on = () => 1; }
export class Sub extends Base { override on = () => 2; hit() { this.on(); } }
export const patch = (base: Base) => { base.on = other; };
`,
  });
  expect(uses(inventory, 'load', 'save', 'send', 'on').filter((use) => use.startsWith('call'))).toEqual([
    'call? method load@2 <- 3',
    'call? function save@5 <- 8',
    'call? method send@5 <- 9',
    'call? function on@11 <- 11',
  ]);
});

it('names the same declarations whatever order the files come in', () => {
  const settings = 'export const settings = { debug: true };\n';
  const config = (file: string) => `import { settings } from './${file}';\nexport const config = settings;\n`;
  const names = (inventory: Inventory) => inventory.symbols.map((symbol) => symbol.name);
  expect(names(scanFiles({ 'a.ts': settings, 'b.ts': config('a') }))).toEqual(['settings']);
  expect(names(scanFiles({ 'z.ts': settings, 'b.ts': config('z') }))).toEqual(['settings']);
});

it('links optional interface members that first appear in a subclass', () => {
  const inventory = scanFiles({
    'a.ts': `interface Server { listen(): void; strict?(): boolean }
abstract class Base implements Server { listen() {} }
class Middle extends Base {}
export class Express extends Middle { strict() { return true; } }
export const boot = (server: Server) => server.strict?.();
`,
  });
  expect(uses(inventory, 'strict')).toEqual(['call? method strict@4 <- 5']);
});

it('leaves out overrides that the object cannot have', () => {
  const inventory = scanFiles({
    'a.ts': `abstract class Transport { close() { this.done(); } done() {} }
export class Polling extends Transport { done() {} }
export class Socket extends Transport { stop() { this.done(); } }
export class Child extends Socket { done() {} }
class Mock extends Transport implements Socket { stop() {} done() {} }
export const end = (socket: Socket | undefined) => socket?.done();
export const all = (transport: Transport) => transport.done();
`,
  });
  const [base, polling, child, mock] = [1, 2, 4, 5].map((line) => `method done@${line}`);
  expect(uses(inventory, 'done')).toEqual([
    ...[`call ${base} <- 1`, `call? ${polling} <- 1`, `call? ${child} <- 1`, `call? ${mock} <- 1`],
    ...[`call ${base} <- 3`, `call? ${child} <- 3`, `call? ${mock} <- 3`],
    ...[`call ${base} <- 6`, `call? ${child} <- 6`, `call? ${mock} <- 6`],
    ...[`call ${base} <- 7`, `call? ${polling} <- 7`, `call? ${child} <- 7`, `call? ${mock} <- 7`],
  ]);
});

it('keeps implementations by a class that stands in for a declared one', () => {
  const inventory = scanFiles({
    'types.ts': `export declare class CoreType { fetch(): void }
export declare class AppType extends CoreType {}
`,
    'app.ts': `import type { AppType, CoreType } from './types';
class Core implements CoreType { fetch() {} }
export const App = (class App extends Core {}) as unknown as typeof AppType;
export const serve = (app: AppType) => app.fetch();
`,
  });
  expect(uses(inventory, 'fetch')).toEqual(['call? method fetch@2 <- 4']);
});

it('keeps overrides of classes whose base cannot be tied to a declaration', () => {
  const inventory = scanFiles({
    'a.ts': `class Base { run() {} }
class Panel extends Base {}
const mixin = <T extends new (...args: any[]) => object>(base: T) => class extends base {};
export class Mixed extends mixin(Panel) { override run() {} }
export const go = (panel: Panel) => panel.run();
`,
  });
  expect(uses(inventory, 'run')).toEqual(['call method run@1 <- 5', 'call? method run@4 <- 5']);
});

it('follows functions in an object whose type makes up its keys', () => {
  const inventory = scanFiles({
    'a.ts': `const listeners: Record<'open' | 'close', () => void> = { open: () => {}, close() {} };
export const start = () => listeners.open();
export const stop = listeners.close;
`,
  });
  expect(uses(inventory, 'open', 'close')).toEqual(['call? function open@1 <- 2', 'read? method close@1 <- 3']);
});

const commonJs = config.replace('"types":[]', '"types":[],"allowJs":true');

it('follows functions that CommonJS modules assign', () => {
  const inventory = scanFiles({
    'tsconfig.json': commonJs,
    'warn.js': 'module.exports = function warn(text) { return text; };\n',
    'tools.js': `exports.load = function load() {};
exports.pick = function first() {};
exports.pick = function second() {};
exports.idle = function idle() {};
`,
    'create.js': `function create() {}
create.sync = function sync() {};
exports = module.exports = create;
`,
    'use.js': `const warn = require('./warn');
const tools = require('./tools');
const create = require('./create');
warn('a');
tools.load();
tools.pick();
create();
create.sync();
`,
  });
  expect(codes(inventory)).toEqual([]);
  const calls = uses(inventory, 'warn', 'load', 'first', 'second', 'create', 'sync').filter((use) =>
    use.startsWith('call'),
  );
  expect(calls).toEqual([
    'call function warn@1 <- 4',
    'call function load@1 <- 5',
    'call? function first@2 <- 6',
    'call? function second@3 <- 6',
    'call function create@1 <- 7',
    'call function sync@2 <- 8',
  ]);
  expect(findingNames(inventory)).toEqual(['idle']);
  expect(inventory.exports.filter((entry) => entry.name === 'export=').map((entry) => entry.file)).toEqual([
    'create.js',
    'warn.js',
  ]);
});

it('finds the JavaScript behind a declaration file and keeps its types', () => {
  const inventory = scanFiles({
    'tsconfig.json': commonJs,
    'comment.d.ts': `declare class Comment { constructor(text?: string); hello(): number; static of(): Comment }
export = Comment;
`,
    'comment.js': `class Comment { constructor(text) {} hello() { return 1; } static of() { return new Comment(); } unused() {} }
module.exports = Comment;
`,
    'api.d.ts': `import Comment = require('./comment');
export interface Hooks { ready(): void }
export function make(hooks: Hooks): Comment;
`,
    'api.js': `const Comment = require('./comment');
exports.make = function make(hooks) { return new Comment(); };
`,
    'use.js': `const Comment = require('./comment');
const { make } = require('./api');
new Comment().hello();
Comment.of();
make({ ready() {} }).hello();
`,
  });
  expect(codes(inventory)).toEqual([]);
  const runs = uses(inventory, 'hello', 'of', 'make', 'constructor').filter((use) => /^(call|construct)/.test(use));
  expect(runs.toSorted()).toEqual([
    'call function make@2 <- 5',
    'call method hello@1 <- 3',
    'call method hello@1 <- 5',
    'call method of@1 <- 4',
    'construct constructor constructor@1 <- 1',
    'construct constructor constructor@1 <- 2',
    'construct constructor constructor@1 <- 3',
  ]);
  expect(findingNames(inventory)).toEqual(['unused']);
  expect(inventory.modules.map((entry) => entry.resolvedFile)).not.toContain('comment.d.ts');
});

it('does not report interfaces that add to types from outside the project', () => {
  const inventory = scanFiles({
    'a.ts': `export {};
declare global {
  interface Array<T> { last(): T }
  namespace NodeJS { interface ProcessEnv { KEY: string } }
  interface Mine { a: 1 }
}
`,
    'b.ts': `export {};
declare module 'server' { interface Request { user: string } }
declare module './c' { interface Local { b: 1 } }
`,
    'c.ts': 'export interface Local { a: 1 }\n',
  });
  expect(findingNames(inventory).toSorted()).toEqual(['Local', 'Local', 'Mine']);
});

it('resolves imports through baseUrl, which TypeScript 7 no longer reads', () => {
  const inventory = scanFiles({
    'tsconfig.json':
      '{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","types":[],"noEmit":true,"baseUrl":"src","paths":{"~/*":["lib/*"]}}}',
    'src/main.ts': "import { a } from 'lib/a';\nimport { b } from '~/b';\na();\nb();\n",
    'src/lib/a.ts': 'export const a = () => 1;\n',
    'src/lib/b.ts': 'export const b = () => 1;\n',
  });
  expect(inventory.diagnostics).toEqual([]);
  expect(uses(inventory, 'a', 'b').filter((use) => use.startsWith('call'))).toEqual([
    'call function a@1 <- 3',
    'call function b@1 <- 4',
  ]);
});
