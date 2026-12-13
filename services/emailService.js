const { Resend } = require('resend');
const logger = require('../utils/logger');

const resend = new Resend(process.env.RESEND_API_KEY);

const FROM = process.env.EMAIL_FROM || 'Peak <hello@repliapp.work>';

const siteUrl = () => (process.env.FRONTEND_URL || 'https://peak.repliapp.work').replace(/\/+$/, '');

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The SDK resolves with { error } instead of throwing. */
const deliver = async (message) => {
    const { error } = await resend.emails.send(message);
    if (error) throw new Error(error.message || error.name);
};

/**
 * Send a verification email to a new user.
 */
exports.sendVerificationEmail = async (email, token, username) => {
    try {
        const verifyUrl = `${siteUrl()}/verify-email/${token}`;
        
        await deliver({
            from: FROM,
            to: email,
            subject: 'Verify your Peak Account',
            text: `Hello ${username}, please verify your account using this link: ${verifyUrl}`,
            html: `
                <p>Hello ${escapeHtml(username)},</p>
                <p>Thank you for joining Peak. Please click the link below to verify your email address and activate your account:</p>
                <p><a href="${verifyUrl}">${verifyUrl}</a></p>
                <p>This link expires in 24 hours.</p>
                <br />
                <p>If you did not sign up for this account, please ignore this email.</p>
                <p>Best regards,<br />The Peak Team</p>
            `
        });
        
        logger.info({ email }, 'Verification email sent via Resend');
    } catch (err) {
        logger.error({ err: err.message, stack: err.stack, email }, 'Failed to send verification email');
        throw new Error(`Email transmission failed: ${err.message}`);
    }
};

/**
 * Send a temporary password to a legacy Firebase user.
 */
exports.sendMigrationEmail = async (email, tempPassword, username) => {
    try {
        await deliver({
            from: FROM,
            to: email,
            subject: 'Account Migration - Peak',
            text: `Hello ${username}, your account has been migrated. Use temporary password: ${tempPassword}`,
            html: `
                <p>Hello ${escapeHtml(username)},</p>
                <p>We've updated our identity system. Use the temporary password below to log in:</p>
                <p><strong>${tempPassword}</strong></p>
                <p>We recommend changing this password immediately after logging in.</p>
                <p>See you in the Arena!</p>
            `
        });
        
        logger.info({ email }, 'Migration email sent via Resend');
    } catch (err) {
        logger.error({ err, email }, 'Failed to send migration email');
        throw new Error('Migration email failed.');
    }
};

/**
 * Send a password reset link to a user.
 */
exports.sendPasswordResetEmail = async (email, token, username) => {
    try {
        const resetUrl = `${siteUrl()}/reset-password/${token}`;
        
        await deliver({
            from: FROM,
            to: email,
            subject: 'Reset your Peak Password',
            text: `Use this link to reset your password: ${resetUrl}`,
            html: `
                <p>Hello ${escapeHtml(username)},</p>
                <p>You requested a password reset. Please click the link below to set a new password:</p>
                <p><a href="${resetUrl}">${resetUrl}</a></p>
                <p>This link will expire in 1 hour.</p>
            `
        });
        
        logger.info({ email }, 'Password reset email sent via Resend');
    } catch (err) {
        logger.error({ err, email }, 'Failed to send password reset email');
        throw new Error('Override transmission failed.');
    }
};
