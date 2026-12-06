// The few Node APIs this package uses, so it builds without @types/node.
// Never emitted: public types must not refer to anything declared here.

interface NodeProcess {
  env: Record<string, string | undefined>;
  argv: string[];
  pid: number;
  exitCode?: number;
  getuid?: () => number;
  cwd(): string;
  stdout: { write(chunk: string): boolean };
  stderr: { write(chunk: string): boolean };
}
declare var process: NodeProcess;

interface NodeRequire {
  (id: string): any;
  main: unknown;
}
declare var require: NodeRequire;
declare var module: unknown;

declare class Buffer extends Uint8Array {
  static from(value: string): Buffer;
  toString(encoding?: string): string;
}

declare module 'node:fs' {
  export interface Stats {
    uid: number;
    isFile(): boolean;
    isDirectory(): boolean;
  }
  export interface Dirent {
    name: string;
    isFile(): boolean;
    isDirectory(): boolean;
  }
  export function existsSync(path: string): boolean;
  export function lstatSync(path: string): Stats;
  export function statSync(path: string): Stats;
  export function readFileSync(path: string, encoding: 'utf8'): string;
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[];
  export function writeFileSync(path: string, data: string, options?: { mode?: number; flag?: string }): void;
  export function appendFileSync(path: string, data: string): void;
  export function mkdirSync(path: string, options?: { recursive?: boolean; mode?: number }): void;
  export function renameSync(from: string, to: string): void;
}

declare module 'node:path' {
  export const sep: string;
  export function join(...parts: string[]): string;
  export function resolve(...parts: string[]): string;
  export function relative(from: string, to: string): string;
  export function dirname(path: string): string;
  export function basename(path: string): string;
}

declare module 'node:os' {
  export function tmpdir(): string;
}

declare module 'node:crypto' {
  export interface Hash {
    update(data: string): Hash;
    digest(encoding: 'hex'): string;
  }
  export function createHash(algorithm: string): Hash;
  export function randomBytes(size: number): { toString(encoding: 'hex'): string };
}
