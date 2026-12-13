const express = require('express');
const router = express.Router();
const { noCache } = require('../middleware/cache');


router.use(noCache);

const mongoose = require('mongoose');
const Progress = require('../models/Progress');
const { auth } = require('../middleware/auth');
const User = require('../models/User');
const Problem = require('../models/Problem');
const { recordSolve } = require('../services/userActivityService');

const ALLOWED_STATUSES = new Set(['Todo', 'Review', 'Solved']);
const ALLOWED_RATINGS = new Set(['Easy', 'Medium', 'Hard', 'None', '']);

router.get('/', auth, async (req, res) => {
  try {
    const progressList = await Progress.find({ userId: req.user.id });
    res.json(progressList);
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});

router.post('/', auth, async (req, res) => {
  try {
    const { problemId, status, notes, difficultyRating } = req.body;
    if (!mongoose.Types.ObjectId.isValid(problemId)) {
      return res.status(400).json({ message: 'Invalid problemId' });
    }
    if (status !== undefined && !ALLOWED_STATUSES.has(status)) {
      return res.status(400).json({ message: 'Invalid progress status' });
    }
    if (difficultyRating !== undefined && !ALLOWED_RATINGS.has(difficultyRating)) {
      return res.status(400).json({ message: 'Invalid difficulty rating' });
    }
    if (!(await Problem.exists({ _id: problemId }))) {
      return res.status(404).json({ message: 'Problem not found' });
    }
    const cleanNotes = notes !== undefined ? String(notes).slice(0, 5000) : undefined;

    let progress = await Progress.findOne({ userId: req.user.id, problemId });
    let incomingStatus = status || (progress ? progress.status : 'Todo');
    let nextReviewDate = progress ? progress.nextReviewDate : null;

    if (incomingStatus === 'Solved') {
      const now = new Date();
      if (difficultyRating === 'Easy') nextReviewDate = new Date(new Date().setDate(now.getDate() + 21));
      else if (difficultyRating === 'Medium') nextReviewDate = new Date(new Date().setDate(now.getDate() + 7));
      else if (difficultyRating === 'Hard') nextReviewDate = new Date(new Date().setDate(now.getDate() + 3));
      else if (difficultyRating === 'None') nextReviewDate = null;

      const isNewSolve = !progress || progress.status !== 'Solved';

      if (isNewSolve) {
        let solvePoints = 0;
        if (difficultyRating === 'Easy') solvePoints = 10;
        else if (difficultyRating === 'Medium') solvePoints = 30;
        else if (difficultyRating === 'Hard') solvePoints = 100;

        await recordSolve(req.user.id, 1, solvePoints);
      }


    } else if (incomingStatus === 'Review') {
      const now = new Date();
      nextReviewDate = new Date(new Date().setDate(now.getDate() + 1));
    } else if (incomingStatus === 'Todo') {
      nextReviewDate = null;
    }

    if (progress) {
      if (status) progress.status = status;
      if (cleanNotes !== undefined) progress.notes = cleanNotes;
      if (difficultyRating !== undefined) progress.difficultyRating = difficultyRating;
      progress.nextReviewDate = nextReviewDate;
      await progress.save();
    } else {
      progress = new Progress({
        userId: req.user.id,
        problemId,
        status: incomingStatus,
        notes: cleanNotes || '',
        difficultyRating: difficultyRating || '',
        nextReviewDate
      });
      await progress.save();
    }

    res.json(progress);
  } catch (error) {
    (res.err = error, res.status(500).json({ error: 'Server error' }));
  }
});

module.exports = router;
