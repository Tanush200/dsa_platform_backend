const logger = require('../utils/logger');
const admin = require('firebase-admin');

/**
 * Firebase Admin SDK Initialization
 * This service is used exclusively for verifying Google Social Login tokens.
 * All subsequent session management is handled by our native JWT system.
 */
if (!admin.apps.length) {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    try {
      const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    } catch (err) {
      logger.error({ err }, 'FIREBASE_SERVICE_ACCOUNT_PARSE_ERROR');
      // Fallback to project ID if JSON is invalid
      admin.initializeApp({
        projectId: 'peak-atlas-145b9'
      });
    }
  } else {
    try {
      const localServiceAccount = require('../firebase-service-account.json');
      admin.initializeApp({
        credential: admin.credential.cert(localServiceAccount)
      });
    } catch (_) {
      admin.initializeApp({
        projectId: 'peak-atlas-145b9'
      });
    }
  }
}

const auth = admin.auth();
const messaging = admin.messaging();

module.exports = {
  admin,
  auth,
  messaging,
  verifyIdToken: (token) => auth.verifyIdToken(token)
};
