import { DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { ListObjectsV2Command, ListObjectsV2CommandOutput, S3Client } from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { execFile, execSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

// Initialize AWS SDK clients
const s3 = new S3Client({
  region: 'us-east-1',
  maxAttempts: 5,
  retryMode: 'adaptive'
});
const dynamo = new DynamoDBClient({
  region: 'us-east-1',
  maxAttempts: 5
});

const IMAGES_BUCKET = 'jimandfangzhuo.com-images-us-east-1';
const THUMBNAILS_BUCKET = 'jimandfangzhuo.com-thumbnails-us-east-1';

// Semaphore for concurrency control
class Semaphore {
  private active = 0;
  private queue: (() => void)[] = [];
  constructor(private max: number) { }

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    return new Promise<void>(resolve => {
      this.queue.push(resolve);
    });
  }

  release(): void {
    this.active--;
    if (this.queue.length > 0) {
      this.active++;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

// Check for required tools
function checkDependencies() {
  try {
    execSync('which sips', { stdio: 'ignore' });
  } catch {
    console.error('Error: sips CLI is required (built-in on macOS).');
    process.exit(1);
  }
  try {
    execSync('which ffmpeg', { stdio: 'ignore' });
  } catch {
    console.error('Error: ffmpeg CLI is required. Please install it, e.g., \'brew install ffmpeg\'.');
    process.exit(1);
  }
  try {
    execSync('which exiftool', { stdio: 'ignore' });
  } catch {
    console.error('Error: exiftool CLI is required. Please install it, e.g., \'brew install exiftool\'.');
    process.exit(1);
  }
}

// Find files recursively, skipping hidden files/directories
function getFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  const list = fs.readdirSync(dir);
  for (const file of list) {
    if (file.startsWith('.')) continue;
    const filePath = path.join(dir, file);
    const stat = fs.statSync(filePath);
    if (stat && stat.isDirectory()) {
      results.push(...getFilesRecursively(filePath));
    } else {
      results.push(filePath);
    }
  }
  return results;
}

// Extract metadata in one batch using exiftool
interface ExifMetadata {
  SourceFile: string;
  CreateDate?: string | number;
  DateTimeOriginal?: string | number;
}

function fetchAllMetadata(albumPath: string): Promise<Map<string, ExifMetadata>> {
  return new Promise((resolve) => {
    const absolutePath = path.resolve(albumPath);

    console.log('Extracting image/video metadata in batch...');
    execFile(
      'exiftool',
      ['-json', '-CreateDate', '-DateTimeOriginal', '-d', '%s', '-r', absolutePath],
      { maxBuffer: 100 * 1024 * 1024 },
      (err, stdout) => {
        const metadataMap = new Map<string, ExifMetadata>();
        if (err) {
          console.warn('Warning: exiftool failed to extract metadata in batch. Falling back to individual filesystem stats.', err.message);
          return resolve(metadataMap);
        }
        try {
          const list: ExifMetadata[] = JSON.parse(stdout);
          for (const item of list) {
            if (item.SourceFile) {
              metadataMap.set(path.resolve(item.SourceFile), item);
            }
          }
        } catch (e: unknown) {
          const err2 = e as Error;
          console.warn('Warning: failed to parse exiftool JSON output.', err2.message);
        }
        resolve(metadataMap);
      }
    );
  });
}

// Helper to run external binary safely without shell escaping issues
function runFileCommand(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err) {
        const detail = stderr?.trim().split('\n').slice(-3).join(' | ');
        reject(new Error(detail ? `${err.message} (${detail})` : err.message));
      } else {
        resolve();
      }
    });
  });
}

// Generate video thumbnail using fast seek at 1s, falling back to frame 0 for short clips (< 1s)
async function generateVideoThumbnail(inputPath: string, outputPath: string): Promise<void> {
  const baseOutputArgs = [
    '-map', '0:v:0',
    '-frames:v', '1',
    '-vf', 'scale=600:-2',
    '-q:v', '2',
    '-update', '1',
    outputPath
  ];

  const hasValidOutput = () => fs.existsSync(outputPath) && fs.statSync(outputPath).size > 0;

  try {
    await runFileCommand('ffmpeg', ['-y', '-nostdin', '-ss', '00:00:01', '-i', inputPath, ...baseOutputArgs]);
    if (hasValidOutput()) {
      return;
    }
  } catch {
    // Fall through and retry at frame 0 (handles clips shorter than 1 second)
  }

  await runFileCommand('ffmpeg', ['-y', '-nostdin', '-i', inputPath, ...baseOutputArgs]);
  if (!hasValidOutput()) {
    throw new Error('ffmpeg exited without producing a thumbnail image');
  }
}

// List existing S3 object keys under a prefix
async function listExistingKeys(bucket: string, prefix: string): Promise<Set<string>> {
  const keys = new Set<string>();
  let continuationToken: string | undefined = undefined;
  do {
    const listRes: ListObjectsV2CommandOutput = await s3.send(new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: prefix,
      ContinuationToken: continuationToken
    }));
    if (listRes.Contents) {
      for (const obj of listRes.Contents) {
        if (obj.Key) {
          keys.add(obj.Key);
        }
      }
    }
    continuationToken = listRes.NextContinuationToken;
  } while (continuationToken);
  return keys;
}

const RETRYABLE_ERROR_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'NetworkingError',
  'TimeoutError',
  'RequestTimeout',
  'SlowDown',
  'InternalError',
  'ServiceUnavailable'
]);

function isRetryableUploadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; name?: string; message?: string; $metadata?: { httpStatusCode?: number } };
  if (e.code && RETRYABLE_ERROR_CODES.has(e.code)) return true;
  if (e.name && RETRYABLE_ERROR_CODES.has(e.name)) return true;
  const status = e.$metadata?.httpStatusCode;
  if (status && (status === 408 || status === 429 || status >= 500)) return true;
  if (e.message && /(ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|network|timeout)/i.test(e.message)) return true;
  return false;
}

// Upload a file to S3 with bounded multipart concurrency and exponential backoff retries
async function uploadFileWithRetry(
  bucket: string,
  key: string,
  filePath: string,
  contentType: string,
  label: string,
  maxRetries = 4
): Promise<void> {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const stream = fs.createReadStream(filePath);
    try {
      const upload = new Upload({
        client: s3,
        queueSize: 2,
        partSize: 5 * 1024 * 1024,
        params: {
          Bucket: bucket,
          Key: key,
          Body: stream,
          ContentType: contentType,
          StorageClass: 'INTELLIGENT_TIERING'
        }
      });
      await upload.done();
      return;
    } catch (e: unknown) {
      stream.destroy();
      const err = e as Error;
      if (attempt < maxRetries && isRetryableUploadError(err)) {
        const delayMs = Math.min(1000 * (2 ** attempt) + Math.floor(Math.random() * 500), 15000);
        console.warn(`Retry ${attempt + 1}/${maxRetries} uploading ${label} after error (${err.message}); waiting ${delayMs}ms...`);
        await new Promise(resolve => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    }
  }
}

// Content-type lookup
function getContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.heic':
      return 'image/heic';
    case '.heif':
      return 'image/heif';
    case '.mov':
      return 'video/quicktime';
    case '.mp4':
      return 'video/mp4';
    case '.m4v':
      return 'video/x-m4v';
    case '.avi':
      return 'video/x-msvideo';
    default:
      return 'application/octet-stream';
  }
}

async function main() {
  const args = process.argv.slice(2);
  const albumPath = args[0];
  const coverImage = args[1];

  if (!albumPath || !coverImage) {
    console.error('Usage: load-album <album-path> <cover-image-filename>');
    process.exit(1);
  }

  if (!fs.existsSync(albumPath) || !fs.statSync(albumPath).isDirectory()) {
    console.error(`Error: Album path "${albumPath}" is not a valid directory.`);
    process.exit(1);
  }

  checkDependencies();

  const cleanPath = path.resolve(albumPath);
  const albumName = path.basename(cleanPath);
  const albumId = crypto.randomUUID();
  const createdAt = Math.floor(Date.now() / 1000);

  console.log(`Album Name: ${albumName}`);

  // Confirm sync
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const confirm = await new Promise<string>(resolve => {
    rl.question(`Sync "${albumName}" to S3? [y/N] `, resolve);
  });
  rl.close();

  if (!/^[Yy]$/.test(confirm.trim())) {
    console.log('Aborted.');
    process.exit(0);
  }

  const allFiles = getFilesRecursively(cleanPath);

  // Filter out the video portion of Live Photos
  const imageExtensions = ['.jpg', '.jpeg', '.png', '.heic', '.heif', '.webp', '.gif'];
  const videoExtensions = ['.mp4', '.mov', '.m4v', '.avi'];

  const imageBaseNames = new Set<string>();
  for (const file of allFiles) {
    const ext = path.extname(file).toLowerCase();
    if (imageExtensions.includes(ext)) {
      const dir = path.dirname(file);
      const base = path.basename(file, path.extname(file));
      imageBaseNames.add(path.join(dir, base).toLowerCase());
    }
  }

  const filesToUpload = allFiles.filter(file => {
    const ext = path.extname(file).toLowerCase();
    if (videoExtensions.includes(ext)) {
      const dir = path.dirname(file);
      const base = path.basename(file, path.extname(file));
      const baseKey = path.join(dir, base).toLowerCase();
      if (imageBaseNames.has(baseKey)) {
        console.log(`Skipping video portion of Live Photo: ${path.relative(cleanPath, file)}`);
        return false;
      }
    }
    return true;
  });

  const totalFiles = filesToUpload.length;
  console.log(`Uploading ${totalFiles} files from ${cleanPath}...`);

  // Fetch existing S3 objects from both buckets to support resuming and backfilling missing thumbnails
  console.log('Checking S3 buckets for existing files to enable resume capability...');
  let existingImageKeys = new Set<string>();
  let existingThumbnailKeys = new Set<string>();
  try {
    [existingImageKeys, existingThumbnailKeys] = await Promise.all([
      listExistingKeys(IMAGES_BUCKET, `${albumName}/`),
      listExistingKeys(THUMBNAILS_BUCKET, `${albumName}/`)
    ]);
    console.log(`Found ${existingImageKeys.size} originals and ${existingThumbnailKeys.size} thumbnails already uploaded to S3.`);
  } catch (e: unknown) {
    const err = e as Error;
    console.warn(`Warning: Failed to fetch existing S3 objects: ${err.message}. Proceeding with clean upload.`);
  }

  // Setup temp directory for local thumbnail processing
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'load-album-'));

  // Register cleanup on exit
  const cleanup = () => {
    try {
      if (fs.existsSync(tempDir)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup error
    }
  };
  process.on('exit', cleanup);
  process.on('SIGINT', () => { process.exit(1); });
  process.on('SIGTERM', () => { process.exit(1); });

  // Fetch metadata for all files in batch
  const metadataMap = await fetchAllMetadata(cleanPath);

  // Helper to extract create date for a given file path
  const getCreateDate = (filePath: string): string => {
    const resolvedPath = path.resolve(filePath);
    const meta = metadataMap.get(resolvedPath);
    const takenAt = meta?.CreateDate || meta?.DateTimeOriginal;

    if (takenAt) {
      const cleanTaken = String(takenAt).trim();
      if (/^[0-9]+$/.test(cleanTaken)) {
        return cleanTaken;
      }
    }

    // Fallback 1: File stat mtime
    try {
      const stat = fs.statSync(resolvedPath);
      return String(Math.floor(stat.mtimeMs / 1000));
    } catch {
      // Ignore error and fall through
    }

    // Fallback 2: Current timestamp
    return String(Math.floor(Date.now() / 1000));
  };

  // Concurrency semaphores
  const cpuSemaphore = new Semaphore(4);       // Limit thumbnail/conversion work to 4 parallel processes
  const networkSemaphore = new Semaphore(5);   // Limit uploads to 5 parallel files (x2 parts = 10 streams max)

  let completedCount = 0;

  // Process a single file
  const processFile = async (filePath: string) => {
    const relativePath = path.relative(cleanPath, filePath);
    const ext = path.extname(filePath).toLowerCase();

    const takenAt = getCreateDate(filePath);
    const isHeic = ['.heic', '.heif'].includes(ext);

    // Compute destination key early to check if already uploaded
    let uploadRelativePath = relativePath;
    if (isHeic) {
      const baseNameWithoutExt = path.basename(relativePath, path.extname(relativePath));
      const dirName = path.dirname(relativePath);
      uploadRelativePath = dirName === '.' ? `${baseNameWithoutExt}.jpg` : path.join(dirName, `${baseNameWithoutExt}.jpg`);
    }

    const destinationKey = `${takenAt}-${uploadRelativePath}`;
    const s3Key = `${albumName}/${destinationKey}`;

    const isVideo = ['.mp4', '.mov', '.m4v', '.avi'].includes(ext);
    const isImage = isHeic || ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext);
    const needsThumbnail = isImage || isVideo;

    const originalExists = existingImageKeys.has(s3Key);
    const thumbnailExists = !needsThumbnail || existingThumbnailKeys.has(s3Key);

    if (originalExists && thumbnailExists) {
      completedCount++;
      console.log(`(${completedCount}/${totalFiles}) Skipping (already uploaded): ${relativePath}`);
      return;
    }

    let uploadFilePath = filePath;
    let tempConvertedPath: string | null = null;
    const tempThumbnail = path.join(tempDir, `${destinationKey}.jpg`);

    try {
      if (isHeic && !originalExists) {
        const tempConvertedName = `${crypto.randomUUID()}.jpg`;
        tempConvertedPath = path.join(tempDir, tempConvertedName);

        await cpuSemaphore.acquire();
        try {
          console.log(`Converting HEIC ${relativePath} to JPG...`);
          await runFileCommand('sips', ['-s', 'format', 'jpeg', filePath, '--out', tempConvertedPath]);
        } catch (e: unknown) {
          const err = e as Error;
          console.error(`Failed to convert ${relativePath} to JPG:`, err.message);
          throw err;
        } finally {
          cpuSemaphore.release();
        }

        uploadFilePath = tempConvertedPath;
      }

      // 1. Generate thumbnail if missing (CPU bound)
      let hasThumbnail = false;
      if (!thumbnailExists) {
        await cpuSemaphore.acquire();
        try {
          fs.mkdirSync(path.dirname(tempThumbnail), { recursive: true });
          if (isImage) {
            await runFileCommand('sips', ['-s', 'format', 'jpeg', '-Z', '600', uploadFilePath, '--out', tempThumbnail]);
            hasThumbnail = fs.existsSync(tempThumbnail) && fs.statSync(tempThumbnail).size > 0;
          } else if (isVideo) {
            await generateVideoThumbnail(uploadFilePath, tempThumbnail);
            hasThumbnail = true;
          }
        } catch (e: unknown) {
          const err = e as Error;
          console.warn(`Warning: Failed to generate thumbnail for ${relativePath}: ${err.message}`);
        } finally {
          cpuSemaphore.release();
        }
      }

      if (originalExists && !hasThumbnail) {
        completedCount++;
        console.log(`(${completedCount}/${totalFiles}) Original already uploaded, thumbnail still missing: ${relativePath}`);
        return;
      }

      // 2. Upload missing assets to S3 (Network bound)
      await networkSemaphore.acquire();
      try {
        if (!originalExists) {
          await uploadFileWithRetry(
            IMAGES_BUCKET,
            s3Key,
            uploadFilePath,
            getContentType(uploadFilePath),
            relativePath
          );
        }

        if (!thumbnailExists && hasThumbnail && fs.existsSync(tempThumbnail)) {
          await uploadFileWithRetry(
            THUMBNAILS_BUCKET,
            s3Key,
            tempThumbnail,
            'image/jpeg',
            `thumbnail for ${relativePath}`
          );
        }

        completedCount++;
        const action = originalExists ? 'Uploaded missing thumbnail for' : 'Uploaded';
        console.log(`(${completedCount}/${totalFiles}) ${action} ${relativePath} as ${destinationKey}`);
      } catch (e: unknown) {
        const err = e as Error;
        console.error(`Error uploading file ${relativePath}:`, err.message);
        throw err;
      } finally {
        networkSemaphore.release();
      }
    } finally {
      // Clean up temp thumbnail file immediately to save disk space
      try {
        if (fs.existsSync(tempThumbnail)) {
          fs.unlinkSync(tempThumbnail);
        }
      } catch {
        // Ignore
      }
      // Clean up converted HEIC temp file (never the original source file)
      if (tempConvertedPath) {
        try {
          if (fs.existsSync(tempConvertedPath)) {
            fs.unlinkSync(tempConvertedPath);
          }
        } catch {
          // Ignore
        }
      }
    }
  };

  // Run all processes concurrently and wait for all to settle so in-flight uploads finish cleanly
  const results = await Promise.allSettled(filesToUpload.map(file => processFile(file)));
  const failures = results
    .map((res, idx) => ({ res, file: path.relative(cleanPath, filesToUpload[idx]) }))
    .filter((entry): entry is { res: PromiseRejectedResult; file: string } => entry.res.status === 'rejected');

  if (failures.length > 0) {
    console.error(`\nSync failed with ${failures.length} error(s):`);
    for (const { file, res } of failures) {
      const reason = res.reason instanceof Error ? res.reason.message : String(res.reason);
      console.error(`  - ${file}: ${reason}`);
    }
    console.error('Re-run the script to resume; already uploaded files and thumbnails will be skipped.');
    cleanup();
    process.exit(1);
  }

  // Cover image key logic
  const coverImagePath = path.join(cleanPath, coverImage);
  let coverImageObjectKey = coverImage;

  if (fs.existsSync(coverImagePath)) {
    const coverImageTimestamp = getCreateDate(coverImagePath);
    let coverName = coverImage;
    const coverExt = path.extname(coverImage).toLowerCase();
    if (['.heic', '.heif'].includes(coverExt)) {
      const coverBase = path.basename(coverImage, path.extname(coverImage));
      coverName = `${coverBase}.jpg`;
    }
    coverImageObjectKey = `${coverImageTimestamp}-${coverName}`;
  }

  // Write metadata to DynamoDB
  console.log('Writing metadata to DynamoDB...');
  try {
    await dynamo.send(new PutItemCommand({
      TableName: 'AlbumMetadata',
      Item: {
        albumId: { S: albumId },
        albumName: { S: albumName },
        coverImageObjectKey: { S: coverImageObjectKey },
        createdAt: { N: String(createdAt) }
      }
    }));
    console.log('Successfully added entry to DynamoDB.');
  } catch (e: unknown) {
    const err = e as Error;
    console.error('Failed to write to DynamoDB:', err.message);
    cleanup();
    process.exit(1);
  }

  cleanup();
  console.log(`Sync of "${albumName}" completed successfully!`);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
