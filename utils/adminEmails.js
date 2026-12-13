const ADMIN_EMAILS = new Set(
  [
    'tanush.saha05@gmail.com',
    ...(process.env.ADMIN_EMAILS ? process.env.ADMIN_EMAILS.split(',') : []),
  ]
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);

module.exports = { ADMIN_EMAILS };
