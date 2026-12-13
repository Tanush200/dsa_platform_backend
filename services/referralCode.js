// Referral codes are 8 random digits. The unique index on User.referralCode is the final guard.
const crypto = require('crypto');

const isNumericCode = (code) => /^\d{8}$/.test(String(code || ''));

/** Strips spaces and dashes, so a pasted "4821 9375" still works. */
const cleanCode = (code) => String(code || '').toUpperCase().replace(/[^0-9A-Z]/g, '');

async function newReferralCode(User) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = String(crypto.randomInt(10000000, 100000000));
    if (!(await User.exists({ referralCode: code }))) return code;
  }
  throw new Error('Could not generate a unique referral code.');
}

/** Gives a user an 8-digit code, replacing a missing or old letter-and-number one. */
async function ensureReferralCode(User, user) {
  if (isNumericCode(user.referralCode)) return user.referralCode;
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = await newReferralCode(User);
    try {
      // Only replace the value we read, so two requests at once agree on one code.
      const updated = await User.findOneAndUpdate(
        { _id: user._id, referralCode: user.referralCode || null },
        { $set: { referralCode: code } },
        { returnDocument: 'after' }
      );
      if (updated) return updated.referralCode;
      const latest = await User.findById(user._id).select('referralCode');
      return latest.referralCode;
    } catch (err) {
      if (err.code !== 11000) throw err; // someone else just took this code: try another
    }
  }
  throw new Error('Could not save a referral code.');
}

module.exports = { isNumericCode, cleanCode, newReferralCode, ensureReferralCode };
