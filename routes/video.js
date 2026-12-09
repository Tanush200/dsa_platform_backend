const express = require('express');
const router = express.Router();
const multer = require('multer');
const { auth, admin } = require('../middleware/auth');
const r2Service = require('../services/r2Service');
const logger = require('../utils/logger');

// Store chunks in memory for relaying to Cloudflare R2
const storage = multer.memoryStorage();
const upload = multer({
  storage,
  limits: { fileSize: 100 * 1024 * 1024 }
});

const isValidBriefingKey = (key) =>
  typeof key === 'string' &&
  key.startsWith('briefings/') &&
  !key.includes('..') &&
  !key.includes('\0') &&
  key.length <= 260;

/**
 * Step 1: Initialize Multipart Upload
 * Returns UploadId and a unique fileKey
 */
router.post('/init', auth, admin, async (req, res) => {
  try {
    const { fileName, fileType } = req.body;
    if (!fileName || !fileType) {
      return res.status(400).json({ message: 'fileName and fileType are required' });
    }

    const safeFileName = String(fileName).replace(/[/\\]/g, '_');
    const fileKey = `briefings/${Date.now()}-${safeFileName}`;
    const uploadId = await r2Service.initializeMultipartUpload(fileKey, fileType);

    res.json({ uploadId, fileKey });
  } catch (err) {
    logger.error(err, 'Failed to initialize R2 multipart upload');
    res.status(500).json({ message: 'Internal Server Error' });
  }
});

/**
 * Step 2: Upload a Chunk
 * Expects file chunk in 'chunk' field, partNumber, uploadId, and fileKey
 */
router.post('/chunk', auth, admin, upload.single('chunk'), async (req, res) => {
  try {
    const { uploadId, fileKey, partNumber } = req.body;
    if (!req.file || !uploadId || !fileKey || !partNumber) {
      return res.status(400).json({ message: 'chunk, uploadId, fileKey, and partNumber are required' });
    }
    if (!isValidBriefingKey(fileKey)) {
      return res.status(400).json({ message: 'Invalid fileKey' });
    }

    const eTag = await r2Service.uploadPart(fileKey, uploadId, parseInt(partNumber, 10), req.file.buffer);

    res.json({ eTag });
  } catch (err) {
    logger.error(err, 'Failed to upload R2 part');
    res.status(500).json({ message: 'Internal Server Error' });
  }
});

/**
 * Step 3: Complete Multipart Upload
 * Expects list of {ETag, PartNumber} objects
 */
router.post('/complete', auth, admin, async (req, res) => {
  try {
    const { uploadId, fileKey, parts } = req.body;
    if (!uploadId || !fileKey || !Array.isArray(parts)) {
      return res.status(400).json({ message: 'uploadId, fileKey, and parts are required' });
    }
    if (!isValidBriefingKey(fileKey)) {
      return res.status(400).json({ message: 'Invalid fileKey' });
    }

    const videoUrl = await r2Service.completeMultipartUpload(fileKey, uploadId, parts);

    res.json({ message: 'Upload complete', videoUrl });
  } catch (err) {
    logger.error(err, 'Failed to complete R2 multipart upload');
    res.status(500).json({ message: 'Internal Server Error' });
  }
});

/**
 * Abort an incomplete Multipart Upload
 */
router.post('/abort', auth, admin, async (req, res) => {
  try {
    const { uploadId, fileKey } = req.body;
    if (!uploadId || !fileKey) {
      return res.status(400).json({ message: 'uploadId and fileKey are required' });
    }
    if (!isValidBriefingKey(fileKey)) {
      return res.status(400).json({ message: 'Invalid fileKey' });
    }

    await r2Service.abortMultipartUpload(fileKey, uploadId);
    res.json({ message: 'Multipart upload aborted' });
  } catch (err) {
    logger.error(err, 'Failed to abort R2 multipart upload');
    res.status(500).json({ message: 'Internal Server Error' });
  }
});

/**
 * Optional: Get a pre-signed URL for a video
 */
router.get('/url/:key', auth, async (req, res) => {
  try {
    const decodedKey = decodeURIComponent(req.params.key || '');
    if (!isValidBriefingKey(decodedKey)) {
      return res.status(400).json({ message: 'Invalid video key' });
    }
    const url = await r2Service.getPresignedUrl(decodedKey);
    res.json({ url });
  } catch (err) {
    logger.error(err, 'Failed to get R2 signed URL');
    res.status(500).json({ message: 'Internal Server Error' });
  }
});

module.exports = router;
