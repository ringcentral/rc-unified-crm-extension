import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { extract } from 'tar';

const distributionUrl = 'https://s3-us-west-2.amazonaws.com/dynamodb-local/dynamodb_local_latest.tar.gz';
const jarName = 'DynamoDBLocal.jar';
const librariesName = 'DynamoDBLocal_lib';

export async function installDynamoDbLocal(installPath: string): Promise<void> {
  const installedJar = path.join(installPath, jarName);
  if (existsSync(installedJar)) return;

  const cachePath = path.dirname(installPath);
  await mkdir(cachePath, { recursive: true });
  const stagingPath = await mkdtemp(path.join(cachePath, 'dynamodb-local-'));

  try {
    const checksumResponse = await fetch(distributionUrl + '.sha256');
    if (!checksumResponse.ok) throw new Error('DynamoDB Local checksum download failed (HTTP ' + checksumResponse.status + ')');
    const expectedHash = (await checksumResponse.text()).trim().split(/\s+/, 1)[0].toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error('Invalid DynamoDB Local checksum');

    const archiveResponse = await fetch(distributionUrl);
    if (!archiveResponse.ok || !archiveResponse.body) {
      throw new Error('DynamoDB Local archive download failed (HTTP ' + archiveResponse.status + ')');
    }
    const archivePath = path.join(stagingPath, 'dynamodb-local.tar.gz');
    await pipeline(archiveResponse.body, createWriteStream(archivePath));

    const hash = createHash('sha256');
    for await (const chunk of createReadStream(archivePath)) {
      hash.update(chunk);
    }
    if (hash.digest('hex') !== expectedHash) throw new Error('DynamoDB Local archive checksum mismatch');

    const unpackedPath = path.join(stagingPath, 'distribution');
    await mkdir(unpackedPath);
    await extract({ file: archivePath, cwd: unpackedPath, strict: true });
    if (!existsSync(path.join(unpackedPath, jarName)) || !existsSync(path.join(unpackedPath, librariesName))) {
      throw new Error('DynamoDB Local archive is missing the JAR or native libraries');
    }

    // A concurrent invocation may have installed the distribution while we downloaded it.
    try {
      await rename(unpackedPath, installPath);
    } catch (error) {
      if (!existsSync(installedJar)) throw error;
    }
  } finally {
    await rm(stagingPath, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const scriptRoot = path.resolve(__dirname, '..');
  const projectPath = path.basename(scriptRoot) === '.ts-build' ? path.resolve(scriptRoot, '..') : scriptRoot;
  const dbPath = path.join(projectPath, '.dynamodb');
  const installPath = path.join(homedir(), '.cache', 'app-connect', 'dynamodb-local');
  await installDynamoDbLocal(installPath);
  await mkdir(dbPath, { recursive: true });

  const javaBinary = process.platform === 'win32' ? 'java.exe' : 'java';
  const configuredJava = process.env.JAVA_HOME && path.join(process.env.JAVA_HOME, 'bin', javaBinary);
  const java = configuredJava && existsSync(configuredJava) ? configuredJava : javaBinary;
  const child = spawn(java, [
    '-Djava.library.path=./' + librariesName,
    '-jar', jarName,
    '-port', '8000',
    '-sharedDb',
    '-dbPath', dbPath,
  ], { cwd: installPath, stdio: 'inherit' });
  const stop = () => child.kill();
  process.once('exit', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const [code] = await once(child, 'exit');
    process.exitCode = code ?? 1;
  } finally {
    process.off('exit', stop);
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (require.main === module) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
