const express = require('express');
const router = express.Router();
const Problem = require('../models/Problem');
const { auth, admin } = require('../middleware/auth');
const { setCache } = require('../middleware/cache');

router.get('/', [auth, setCache(3600)], async (req, res) => {
  try {
    const problems = await Problem.find().sort({ order: 1, createdAt: 1 }).lean();
    res.json(problems);
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});


router.post('/', [auth, admin], async (req, res) => {
  try {
    const { title, topic, pattern, difficulty, leetcodeLink } = req.body;

    const maxOrder = await Problem.countDocuments();
    const newProblem = new Problem({ title, topic, pattern, difficulty, leetcodeLink, order: maxOrder });
    await newProblem.save();
    res.status(201).json(newProblem);
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});


router.post('/reorder', [auth, admin], async (req, res) => {
  try {
    const updates = req.body;
    if (!Array.isArray(updates)) {
      return res.status(400).json({ error: 'updates must be an array' });
    }
    const ops = updates
      .filter(u => u && typeof u._id === 'string' && /^[a-f0-9]{24}$/i.test(u._id) && Number.isFinite(Number(u.order)))
      .map(({ _id, order }) => ({
        updateOne: {
          filter: { _id },
          update: { $set: { order: Number(order) } }
        }
      }));
    if (ops.length > 0) {
      await Problem.bulkWrite(ops);
    }
    res.json({ message: 'Order updated' });
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});


router.put('/:id', [auth, admin], async (req, res) => {
  try {
    const { title, topic, pattern, difficulty, leetcodeLink, order } = req.body;
    const allowedUpdates = {};
    if (title !== undefined) allowedUpdates.title = title;
    if (topic !== undefined) allowedUpdates.topic = topic;
    if (pattern !== undefined) allowedUpdates.pattern = pattern;
    if (difficulty !== undefined) allowedUpdates.difficulty = difficulty;
    if (leetcodeLink !== undefined) allowedUpdates.leetcodeLink = leetcodeLink;
    if (order !== undefined && Number.isFinite(Number(order))) allowedUpdates.order = Number(order);

    const updatedProblem = await Problem.findByIdAndUpdate(
      req.params.id,
      { $set: allowedUpdates },
      { returnDocument: 'after' }
    );
    res.json(updatedProblem);
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});


router.delete('/:id', [auth, admin], async (req, res) => {
  try {
    await Problem.findByIdAndDelete(req.params.id);
    res.json({ message: 'Problem deleted' });
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});

module.exports = router;
