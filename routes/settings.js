const logger = require('../utils/logger');
const express = require('express');
const router = express.Router();
const Settings = require('../models/Settings');
const { auth, admin } = require('../middleware/auth');


router.get('/pattern-order', auth, async (req, res) => {
  try {
    const setting = await Settings.findOne({ key: 'patternOrder' });
    res.json(setting ? setting.value : []);
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});


router.put('/pattern-order', [auth, admin], async (req, res) => {
  try {
    const { order } = req.body;
    if (!Array.isArray(order)) {
      return res.status(400).json({ error: 'order must be an array' });
    }
    await Settings.replaceOne(
      { key: 'patternOrder' },
      { key: 'patternOrder', value: order },
      { upsert: true }
    );
    res.json({ message: 'Pattern order saved' });
  } catch (error) {
    logger.error({ err: error }, 'Settings PUT error');
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});

module.exports = router;
