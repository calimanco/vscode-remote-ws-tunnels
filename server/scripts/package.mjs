import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const serverDir = path.join(root, 'server');
const packageJsonPath = path.join(serverDir, 'package.json');
const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
const version = String(packageJson.version);
const packageName = `rwt-gateway-${version}`;
const releaseDir = path.join(root, 'release');
const packageDir = path.join(releaseDir, packageName);
const archivePath = path.join(releaseDir, `${packageName}.tar.gz`);
const checksumPath = `${archivePath}.sha256`;

await rm(packageDir, { recursive: true, force: true });
await mkdir(packageDir, { recursive: true });

await cp(path.join(serverDir, 'out'), path.join(packageDir, 'out'), { recursive: true });
await cp(path.join(serverDir, 'default.config.mjs'), path.join(packageDir, 'default.config.mjs'));
await cp(path.join(serverDir, 'README.md'), path.join(packageDir, 'README.md'));
await cp(path.join(serverDir, 'README.zh-CN.md'), path.join(packageDir, 'README.zh-CN.md'));
await cp(path.join(serverDir, 'package.json'), path.join(packageDir, 'package.json'));
await cp(path.join(serverDir, 'package-lock.json'), path.join(packageDir, 'package-lock.json'));
await cp(path.join(serverDir, 'deploy'), path.join(packageDir, 'deploy'), { recursive: true });

await rm(archivePath, { force: true });
execFileSync('tar', ['-czf', archivePath, '-C', releaseDir, packageName], { stdio: 'inherit' });

const checksum = createHash('sha256').update(await readFile(archivePath)).digest('hex');
await writeFile(checksumPath, `${checksum}  ${packageName}.tar.gz\n`);

console.log(`[package:server] ${archivePath}`);
console.log(`[package:server] ${checksumPath}`);
