const {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  GetObjectCommand,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const dotenv = require('dotenv');
const logger = require('../utils/logger');

dotenv.config({ quiet: true });

let cachedClient = null;

/**
 * Resolve the Cloudflare R2 S3-compatible endpoint from env config.
 */
const getR2Endpoint = () => {
  if (process.env.R2_ENDPOINT) {
    return process.env.R2_ENDPOINT.replace(/\/+$/, '');
  }
  if (process.env.R2_ACCOUNT_ID) {
    return `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  }
  return null;
};

const getBucketName = () =>
  process.env.R2_BUCKET || process.env.R2_BUCKET_NAME || 'elix-arena-briefings';

/**
 * Lazily initialize the Cloudflare R2 client so server startup never crashes
 * if R2 environment variables are not yet configured.
 */
const getR2Client = () => {
  if (cachedClient) return cachedClient;

  const endpoint = getR2Endpoint();
  const accessKeyId = process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY;

  if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'Cloudflare R2 is not configured. Set R2_ACCOUNT_ID (or R2_ENDPOINT), R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY.'
    );
  }

  cachedClient = new S3Client({
    region: 'auto',
    endpoint,
    credentials: {
      accessKeyId,
      secretAccessKey,
    },
    // Prevent AWS SDK v3 default flexible checksum headers from breaking R2 multipart uploads
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });

  return cachedClient;
};

/**
 * Start a multipart upload in Cloudflare R2 and return its UploadId.
 */
const initializeMultipartUpload = async (fileKey, fileType) => {
  const command = new CreateMultipartUploadCommand({
    Bucket: getBucketName(),
    Key: fileKey,
    ContentType: fileType,
  });

  const response = await getR2Client().send(command);
  return response.UploadId;
};

/**
 * Upload a single part of an active Cloudflare R2 multipart upload.
 */
const uploadPart = async (fileKey, uploadId, partNumber, body) => {
  const command = new UploadPartCommand({
    Bucket: getBucketName(),
    Key: fileKey,
    UploadId: uploadId,
    PartNumber: partNumber,
    Body: body,
  });

  const response = await getR2Client().send(command);
  return response.ETag;
};

/**
 * Complete a Cloudflare R2 multipart upload and return the public (or signed fallback) URL.
 */
const completeMultipartUpload = async (fileKey, uploadId, parts) => {
  const sortedParts = [...parts].sort((a, b) => a.PartNumber - b.PartNumber);

  const command = new CompleteMultipartUploadCommand({
    Bucket: getBucketName(),
    Key: fileKey,
    UploadId: uploadId,
    MultipartUpload: {
      Parts: sortedParts,
    },
  });

  await getR2Client().send(command);

  const publicBaseUrl = process.env.R2_PUBLIC_URL?.replace(/\/+$/, '');
  if (publicBaseUrl) {
    return `${publicBaseUrl}/${fileKey}`;
  }

  logger.warn(
    { fileKey },
    'R2_PUBLIC_URL is not set; returning a 7-day presigned URL instead of a permanent public URL.'
  );
  return getPresignedUrl(fileKey, 604800);
};

/**
 * Abort an incomplete Cloudflare R2 multipart upload to avoid orphaned parts.
 */
const abortMultipartUpload = async (fileKey, uploadId) => {
  const command = new AbortMultipartUploadCommand({
    Bucket: getBucketName(),
    Key: fileKey,
    UploadId: uploadId,
  });

  await getR2Client().send(command);
};

/**
 * Generate a presigned GET URL for an object stored in Cloudflare R2.
 */
const getPresignedUrl = async (fileKey, expiresIn = 3600) => {
  const command = new GetObjectCommand({
    Bucket: getBucketName(),
    Key: fileKey,
  });

  return getSignedUrl(getR2Client(), command, { expiresIn });
};

module.exports = {
  initializeMultipartUpload,
  uploadPart,
  completeMultipartUpload,
  abortMultipartUpload,
  getPresignedUrl,
};
