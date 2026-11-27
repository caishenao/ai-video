import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type BucketLocationConstraint,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface MediaStorageConfig {
  mode: 'local' | 's3';
  mediaDir: string;
  endpoint: string;
  publicEndpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

export interface MediaStorage {
  readonly mode: 'local' | 's3';
  ensureReady(): Promise<void>;
  put(key: string, body: Buffer | Readable, mime: string, size: number): Promise<void>;
  read(key: string): Promise<Readable>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  signRead(key: string, expiresIn: number, method?: 'GET' | 'HEAD', responseContentDisposition?: string): Promise<string>;
  localPath(key: string): string | undefined;
}

export function normalizeMediaKey(value: string): string {
  const key = value.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = key.split('/');
  if (!key.startsWith('media/') || segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('非法媒体路径');
  }
  return key;
}

class LocalMediaStorage implements MediaStorage {
  readonly mode = 'local' as const;

  constructor(private readonly mediaDir: string) {}

  async ensureReady(): Promise<void> {}

  async put(key: string, body: Buffer | Readable): Promise<void> {
    const target = this.localPath(key)!;
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    if (Buffer.isBuffer(body)) {
      await fs.promises.writeFile(target, body);
    } else {
      await pipeline(body, fs.createWriteStream(target));
    }
  }

  async read(key: string): Promise<Readable> {
    return fs.createReadStream(this.localPath(key)!);
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.promises.access(this.localPath(key)!);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await fs.promises.rm(this.localPath(key)!, { force: true });
  }

  async signRead(): Promise<string> {
    throw new Error('本地媒体存储不支持预签名 URL');
  }

  localPath(key: string): string {
    const normalized = normalizeMediaKey(key);
    const root = path.resolve(this.mediaDir);
    const target = path.resolve(root, normalized.slice('media/'.length));
    if (!target.startsWith(`${root}${path.sep}`)) throw new Error('非法媒体路径');
    return target;
  }
}

class S3MediaStorage implements MediaStorage {
  readonly mode = 's3' as const;
  private readonly client: S3Client;
  private readonly signingClient: S3Client;
  private ready?: Promise<void>;

  constructor(private readonly config: MediaStorageConfig) {
    if (!config.accessKeyId || !config.secretAccessKey) throw new Error('S3_ACCESS_KEY 和 S3_SECRET_KEY 必填');
    const clientConfig = {
      region: config.region,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      forcePathStyle: config.forcePathStyle,
    };
    this.client = new S3Client({ ...clientConfig, endpoint: config.endpoint });
    this.signingClient = config.publicEndpoint && config.publicEndpoint !== config.endpoint
      ? new S3Client({ ...clientConfig, endpoint: config.publicEndpoint })
      : this.client;
  }

  async ensureReady(): Promise<void> {
    if (!this.ready) {
      this.ready = this.ensureBucket();
    }
    await this.ready;
  }

  async put(key: string, body: Buffer | Readable, mime: string, size: number): Promise<void> {
    await this.ensureReady();
    await this.client.send(new PutObjectCommand({
      Bucket: this.config.bucket,
      Key: normalizeMediaKey(key),
      Body: body,
      ContentLength: size,
      ContentType: mime,
    }));
  }

  async read(key: string): Promise<Readable> {
    await this.ensureReady();
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: normalizeMediaKey(key) }));
    if (!result.Body || typeof (result.Body as Readable).pipe !== 'function') throw new Error('S3 返回了空媒体内容');
    return result.Body as Readable;
  }

  async exists(key: string): Promise<boolean> {
    await this.ensureReady();
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: normalizeMediaKey(key) }));
      return true;
    } catch (error) {
      if (isNotFound(error)) return false;
      throw error;
    }
  }

  async delete(key: string): Promise<void> {
    await this.ensureReady();
    await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: normalizeMediaKey(key) }));
  }

  async signRead(key: string, expiresIn: number, method: 'GET' | 'HEAD' = 'GET', responseContentDisposition?: string): Promise<string> {
    await this.ensureReady();
    const command = method === 'HEAD'
      ? new HeadObjectCommand({ Bucket: this.config.bucket, Key: normalizeMediaKey(key) })
      : new GetObjectCommand({
        Bucket: this.config.bucket,
        Key: normalizeMediaKey(key),
        ResponseContentDisposition: responseContentDisposition,
      });
    return getSignedUrl(this.signingClient, command, { expiresIn });
  }

  localPath(): undefined {
    return undefined;
  }

  private async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.config.bucket }));
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    const bucketConfig = this.config.region === 'us-east-1'
      ? undefined
      : { LocationConstraint: this.config.region as BucketLocationConstraint };
    try {
      await this.client.send(new CreateBucketCommand({
        Bucket: this.config.bucket,
        ...(bucketConfig ? { CreateBucketConfiguration: bucketConfig } : {}),
      }));
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name !== 'BucketAlreadyOwnedByYou' && name !== 'BucketAlreadyExists') throw error;
    }
  }
}

function isNotFound(error: unknown): boolean {
  const value = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return value.$metadata?.httpStatusCode === 404 || value.name === 'NotFound' || value.name === 'NoSuchKey' || value.name === 'NoSuchBucket' || value.Code === 'NoSuchKey';
}

export function createMediaStorage(config: MediaStorageConfig): MediaStorage {
  if (config.mode === 'local') return new LocalMediaStorage(config.mediaDir);
  if (config.mode === 's3') return new S3MediaStorage(config);
  throw new Error(`不支持的媒体存储模式: ${String(config.mode)}`);
}
