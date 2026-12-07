import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { create } from 'tar';
import { installDynamoDbLocal } from '../scripts/dynamo-local';

describe('DynamoDB Local installer', () => {
  let directory: string;
  let installPath: string;
  let archive: Uint8Array;
  let checksum: string;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'app-connect-dynamo-test-'));
    installPath = path.join(directory, 'installed');
    const source = path.join(directory, 'source');
    await mkdir(path.join(source, 'DynamoDBLocal_lib'), { recursive: true });
    await writeFile(path.join(source, 'DynamoDBLocal.jar'), 'fixture JAR');
    await writeFile(path.join(source, 'DynamoDBLocal_lib', 'native-library'), 'fixture library');
    const archivePath = path.join(directory, 'fixture.tar.gz');
    await create({ file: archivePath, cwd: source, gzip: true }, ['DynamoDBLocal.jar', 'DynamoDBLocal_lib']);
    archive = new Uint8Array(await readFile(archivePath));
    checksum = createHash('sha256').update(archive).digest('hex');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  function mockDownload(hash: string) {
    return jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const filename = String(url);
      if (filename.endsWith('dynamodb_local_latest.tar.gz.sha256')) {
        return new Response(hash + ' *dynamodb_local_latest.tar.gz\n');
      }
      if (filename.endsWith('dynamodb_local_latest.tar.gz')) return new Response(archive);
      throw new Error('Unexpected download URL: ' + filename);
    });
  }

  it('verifies and extracts the distribution, then reuses the completed installation', async () => {
    const download = mockDownload(checksum);

    await installDynamoDbLocal(installPath);
    await installDynamoDbLocal(installPath);

    expect(await readFile(path.join(installPath, 'DynamoDBLocal.jar'), 'utf8')).toBe('fixture JAR');
    expect(await readFile(path.join(installPath, 'DynamoDBLocal_lib', 'native-library'), 'utf8')).toBe('fixture library');
    expect(download).toHaveBeenCalledTimes(2);
  });

  it('cleans up after a checksum mismatch and can retry the installation', async () => {
    const badDownload = mockDownload('0'.repeat(64));

    await expect(installDynamoDbLocal(installPath)).rejects.toThrow('archive checksum mismatch');
    expect((await readdir(directory)).sort()).toEqual(['fixture.tar.gz', 'source']);

    badDownload.mockRestore();
    mockDownload(checksum);
    await expect(installDynamoDbLocal(installPath)).resolves.toBeUndefined();
  });
});
