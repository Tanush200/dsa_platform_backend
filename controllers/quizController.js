const logger = require('../utils/logger');
const QuizSession = require('../models/QuizSession');
const QuizEntry = require('../models/QuizEntry');
const TokenTransaction = require('../models/TokenTransaction');
const GkNote = require('../models/GkNote');
const User = require('../models/User');
const { del } = require('../services/redis');
const {
  buildSessionTimes,
  getNextSessionKey,
  getPhaseForSession,
  getCurrentScheduleState,
  getRewardForRank,
  DEFAULT_GS_BANK,
} = require('../utils/quizSchedule');

const DEFAULT_GK_NOTES = [
  {
    title: 'Indian Constitution: Key Fundamental Rights',
    category: 'Polity',
    summary: 'Articles 14 to 32 quick revision for 15-question GS rounds.',
    content:
      '• Article 14: Equality before law\n• Article 17: Abolition of Untouchability\n• Article 19: Six freedoms including speech & expression\n• Article 21: Protection of life and personal liberty\n• Article 21A: Right to free & compulsory education (6-14 years)\n• Article 32: Right to Constitutional Remedies (Heart & Soul of Constitution - Dr. B.R. Ambedkar)',
  },
  {
    title: 'Atmospheric Gases & Planetary Highlights',
    category: 'Science & Space',
    summary: 'Most asked General Science & Astronomy facts.',
    content:
      '• Atmosphere composition: Nitrogen (~78%), Oxygen (~21%), Argon (~0.93%), CO2 (~0.04%)\n• Highest moon count: Saturn\n• Closest planet to Sun: Mercury; Hottest planet: Venus\n• Barometer measures atmospheric pressure; Ammeter measures electric current; Ohm is the SI unit of resistance.',
  },
  {
    title: 'Modern Indian History Timeline',
    category: 'History',
    summary: 'Critical years from 1757 to 1949.',
    content:
      '• 1757: Battle of Plassey\n• 1764: Battle of Buxar\n• 1857: First War of Independence\n• 1935: RBI established (Nationalized in 1949)\n• 1942: Quit India Movement\n• "The Discovery of India" was written by Jawaharlal Nehru.',
  },
  {
    title: 'Indian Rivers, Straits & National Parks',
    category: 'Geography',
    summary: 'High-frequency geography trivia for daily GS quizzes.',
    content:
      '• Kosi River: Known as the "Sorrow of Bihar"\n• Palk Strait: Separates India from Sri Lanka\n• Kaziranga National Park (Assam): Famous for one-horned rhinoceros\n• Sundarbans (West Bengal): Largest mangrove forest & Royal Bengal Tiger habitat.',
  },
];

async function ensureDefaultGkNotes() {
  const count = await GkNote.countDocuments();
  if (count === 0) {
    await GkNote.insertMany(DEFAULT_GK_NOTES);
  }
}

/** Only sessions within a few days of now may be created on demand. */
function isNearbySessionKey(key) {
  const match = /^(\d{4}-\d{2}-\d{2})_(morning|evening)$/.exec(String(key));
  return Boolean(match) && Math.abs(Date.parse(match[1]) - Date.now()) < 3 * 24 * 60 * 60 * 1000;
}

/**
 * Find or create a QuizSession for a dateStr + slot, ensuring 15 GS questions are loaded
 * (admin-configured questions always stay intact; default GS bank fills only if empty).
 */
async function ensureSessionDoc(dateStr, slot) {
  const times = buildSessionTimes(dateStr, slot);
  let session = await QuizSession.findOne({ sessionKey: times.sessionKey });
  if (!session) {
    session = await QuizSession.create({
      ...times,
      questions: DEFAULT_GS_BANK,
    });
  } else {
    let needsSave = false;
    if (!session.questions || session.questions.length === 0) {
      session.questions = DEFAULT_GS_BANK;
      needsSave = true;
    }
    if (!session.lobbyOpenAt || session.lobbyOpenAt.getTime() !== times.lobbyOpenAt.getTime()) {
      session.lobbyOpenAt = times.lobbyOpenAt;
      needsSave = true;
    }
    if (needsSave) {
      await session.save();
    }
  }
  return session;
}

/**
 * Persist rank (and distribute rewards once per session for positive scores) across all valid entries.
 */
async function syncSessionRanksAndRewards(session, allowRewardDistribution = false) {
  const validEntries = await QuizEntry.find({
    sessionKey: session.sessionKey,
    disqualified: false,
  }).sort({ score: -1, totalTimeMs: 1, submittedAt: 1, joinedLobbyAt: 1 });

  for (let idx = 0; idx < validEntries.length; idx++) {
    const entry = validEntries[idx];
    const rank = idx + 1;
    const eligibleReward = entry.score > 0 ? getRewardForRank(rank) : 0;

    let changed = entry.rank !== rank;
    entry.rank = rank;

    if (allowRewardDistribution && eligibleReward > 0 && !entry.rewardCredited) {
      entry.rewardTokens = eligibleReward;
      const updatedUser = await User.findByIdAndUpdate(
        entry.userId,
        { $inc: { tokens: eligibleReward } },
        { returnDocument: 'after' }
      );
      if (updatedUser) {
        await TokenTransaction.create({
          userId: entry.userId,
          type: 'quiz_reward',
          amount: eligibleReward,
          balanceAfter: updatedUser.tokens,
          description: `Rank #${rank} reward in ${session.title}`,
          status: 'completed',
          sessionKey: session.sessionKey,
        });
        await del(`user:session:${entry.userId}`).catch(() => {});
      }
      entry.rewardCredited = true;
      changed = true;
    } else if (entry.rewardTokens === undefined || entry.rewardTokens === null) {
      entry.rewardTokens = 0;
      changed = true;
    }

    if (changed) {
      await entry.save();
    }
  }
}

/**
 * Compute official ranking and distribute token rewards atomically once session.resultAt passes.
 */
async function finalizeSessionResults(sessionKey) {
  const session = await QuizSession.findOne({ sessionKey });
  if (!session) return null;
  // Rewards are one-shot: finalizing early would rank and pay an unfinished quiz.
  if (new Date() < session.resultAt) return session;

  if (!session.resultsFinalized || !session.rewardsDistributed) {
    const locked = await QuizSession.findOneAndUpdate(
      { _id: session._id, rewardsDistributed: false },
      { $set: { resultsFinalized: true, rewardsDistributed: true } },
      { returnDocument: 'after' }
    );
    if (locked) {
      await syncSessionRanksAndRewards(locked, true);
      return locked;
    }
  }

  // Ensure any unranked valid entries get crisp sequential ranks even if finalized earlier
  const hasUnranked = await QuizEntry.exists({
    sessionKey,
    disqualified: false,
    rank: null,
  });
  if (hasUnranked) {
    await syncSessionRanksAndRewards(session, true);
  }

  return QuizSession.findOne({ sessionKey });
}

function sanitizeSessionForUser(session) {
  return {
    _id: session._id,
    sessionKey: session.sessionKey,
    dateStr: session.dateStr,
    slot: session.slot,
    title: session.title,
    description: session.description,
    lobbyOpenAt: session.lobbyOpenAt,
    startTime: session.startTime,
    endTime: session.endTime,
    resultAt: session.resultAt,
    durationSeconds: session.durationSeconds,
    entryFeeTokens: session.entryFeeTokens,
    questionCount: session.questions?.length || 15,
    resultsFinalized: session.resultsFinalized,
  };
}

const PRIZE_TABLE = [
  { label: '1st Place', tokens: 600 },
  { label: '2nd Place', tokens: 400 },
  { label: '3rd Place', tokens: 300 },
  { label: '4th – 10th', tokens: 150 },
  { label: '11th – 30th', tokens: 75 },
  { label: '31st – 100th', tokens: 25 },
];

function parsePagination(query, defaultLimit = 20, maxLimit = 100) {
  const page = Math.max(1, parseInt(query?.page, 10) || 1);
  const rawLimit = parseInt(query?.limit, 10);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(rawLimit, maxLimit))
    : defaultLimit;
  return { page, limit, skip: (page - 1) * limit };
}

function buildPaginationMeta(total, page, limit) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    page,
    limit,
    total,
    totalPages,
    hasMore: page < totalPages,
  };
}

exports.getDashboard = async (req, res) => {
  try {
    const now = new Date();
    const schedule = getCurrentScheduleState(now);

    const [activeSessionDoc, latestSessionDoc, userDoc] = await Promise.all([
      ensureSessionDoc(schedule.activeSession.dateStr, schedule.activeSession.slot),
      QuizSession.findOne({ sessionKey: schedule.latestCompletedSession.sessionKey }),
      User.findById(req.user._id).select(
        'username fullName age onboardingCompleted tokens bannedNextSessionKey email role'
      ),
    ]);

    if (latestSessionDoc && now >= latestSessionDoc.resultAt && !latestSessionDoc.resultsFinalized) {
      await finalizeSessionResults(latestSessionDoc.sessionKey);
    }

    const [myEntry, lobbyCount, latestLeaderboard] = await Promise.all([
      QuizEntry.findOne({ sessionKey: activeSessionDoc.sessionKey, userId: req.user._id }).lean(),
      QuizEntry.countDocuments({ sessionKey: activeSessionDoc.sessionKey }),
      latestSessionDoc
        ? QuizEntry.find({ sessionKey: latestSessionDoc.sessionKey, disqualified: false })
            .sort({ score: -1, totalTimeMs: 1, submittedAt: 1, joinedLobbyAt: 1 })
            .limit(10)
            .populate('userId', 'username fullName nickname')
            .lean()
        : Promise.resolve([]),
    ]);

    const isBannedThisSession =
      Boolean(userDoc?.bannedNextSessionKey) &&
      userDoc.bannedNextSessionKey === activeSessionDoc.sessionKey;

    res.json({
      serverTime: now.toISOString(),
      phase: getPhaseForSession(activeSessionDoc, now),
      user: {
        id: userDoc._id,
        username: userDoc.username,
        fullName: userDoc.fullName || '',
        age: userDoc.age || null,
        onboardingCompleted: Boolean(userDoc.onboardingCompleted),
        tokens: userDoc.tokens ?? 0,
        bannedNextSessionKey: userDoc.bannedNextSessionKey || null,
        role: userDoc.role,
      },
      activeSession: sanitizeSessionForUser(activeSessionDoc),
      myEntry: myEntry || null,
      lobbyCount,
      isBannedThisSession,
      latestCompletedSession: latestSessionDoc ? sanitizeSessionForUser(latestSessionDoc) : null,
      latestLeaderboardPreview: latestLeaderboard.map((e, idx) => ({
        rank: e.rank || idx + 1,
        name: e.userId?.fullName || e.userId?.nickname || e.userId?.username || 'Player',
        score: e.score,
        correctCount: e.correctCount,
        totalTimeMs: e.totalTimeMs,
        rewardTokens: e.rewardTokens,
      })),
      prizeTable: PRIZE_TABLE,
    });
  } catch (err) {
    logger.error({ err }, 'getDashboard error');
    res.status(500).json({ message: 'Failed to load quiz dashboard' });
  }
};

exports.joinSession = async (req, res) => {
  try {
    const now = new Date();
    const { sessionKey: requestedKey, entryMethod, adVerified } = req.body;

    const schedule = getCurrentScheduleState(now);
    const targetKey = requestedKey || schedule.activeSession.sessionKey;
    if (!/^\d{4}-\d{2}-\d{2}_(morning|evening)$/.test(String(targetKey))) {
      return res.status(400).json({ message: 'Invalid session key' });
    }
    const [dateStr, slot] = String(targetKey).split('_');

    if (!dateStr || (slot !== 'morning' && slot !== 'evening')) {
      return res.status(400).json({ message: 'Invalid session key' });
    }

    if (!isNearbySessionKey(targetKey)) {
      return res.status(400).json({ message: 'Invalid session key' });
    }
    const session = await ensureSessionDoc(dateStr, slot);

    if (now >= session.endTime) {
      return res.status(400).json({ message: 'This quiz session has already ended.' });
    }

    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (user.accountStatus === 'pending_deletion') {
      return res.status(403).json({ message: 'Account is pending deletion.' });
    }

    if (user.bannedNextSessionKey === session.sessionKey) {
      return res.status(403).json({
        code: 'SESSION_BANNED',
        message:
          'You are banned from this session due to >3 anti-cheat warnings in your previous quiz. You can join the next session.',
      });
    }

    const existingEntry = await QuizEntry.findOne({
      sessionKey: session.sessionKey,
      userId: user._id,
    });

    if (existingEntry) {
      if (existingEntry.disqualified) {
        return res.status(403).json({
          code: 'DISQUALIFIED',
          message: 'You were disqualified from this session due to anti-cheat violations.',
        });
      }
      return res.json({
        message: 'Already entered this session',
        entry: existingEntry,
        tokensRemaining: user.tokens,
        session: sanitizeSessionForUser(session),
      });
    }

    const phase = getPhaseForSession(session, now);
    if (phase === 'COUNTDOWN') {
      return res.status(400).json({
        code: 'LOBBY_NOT_OPEN',
        message: 'Waiting lobby opens only 15 minutes before the session. Tokens cannot be deducted early.',
        lobbyOpenAt: session.lobbyOpenAt,
        startTime: session.startTime,
      });
    }
    if (phase !== 'LOBBY') {
      return res.status(400).json({
        code: 'LOBBY_CLOSED',
        message: 'Waiting lobby is closed because this quiz session has already started.',
        startTime: session.startTime,
      });
    }

    let tokensSpent = 0;
    let resolvedMethod = entryMethod;

    if (resolvedMethod === 'tokens') {
      const fee = session.entryFeeTokens || 7;
      const updatedUser = await User.findOneAndUpdate(
        { _id: user._id, tokens: { $gte: fee } },
        { $inc: { tokens: -fee } },
        { returnDocument: 'after' }
      );
      if (!updatedUser) {
        return res.status(400).json({
          code: 'INSUFFICIENT_TOKENS',
          message: `You need ${fee} tokens to join, or watch an ad for free entry.`,
          tokens: user.tokens ?? 0,
        });
      }
      tokensSpent = fee;
      user.tokens = updatedUser.tokens;
      await del(`user:session:${user._id}`).catch(() => {});
    } else if (resolvedMethod === 'ad') {
      if (!adVerified) {
        return res.status(400).json({ message: 'Please complete watching the ad to unlock entry.' });
      }
    } else {
      return res.status(400).json({ message: 'entryMethod must be "tokens" or "ad"' });
    }

    let entry;
    try {
      entry = await QuizEntry.create({
        sessionId: session._id,
        sessionKey: session.sessionKey,
        userId: user._id,
        entryMethod: resolvedMethod,
        tokensSpent,
        adVerified: resolvedMethod === 'ad',
        joinedLobbyAt: now,
      });

      if (resolvedMethod === 'tokens' && tokensSpent > 0) {
        await TokenTransaction.create({
          userId: user._id,
          type: 'quiz_entry',
          amount: -tokensSpent,
          balanceAfter: user.tokens,
          description: `Joined ${session.title}`,
          status: 'completed',
          sessionKey: session.sessionKey,
        }).catch((txErr) => {
          logger.error({ err: txErr }, 'quiz_entry TokenTransaction warning');
        });
      }
    } catch (entryErr) {
      if (resolvedMethod === 'tokens' && tokensSpent > 0) {
        await User.findByIdAndUpdate(user._id, { $inc: { tokens: tokensSpent } }).catch(() => {});
        await del(`user:session:${user._id}`).catch(() => {});
      }
      throw entryErr;
    }

    const lobbyCount = await QuizEntry.countDocuments({ sessionKey: session.sessionKey });

    if (global.io) {
      global.io.emit('quiz:lobbyUpdate', { sessionKey: session.sessionKey, lobbyCount });
    }

    res.status(201).json({
      message: 'Entry confirmed! Welcome to the Waiting Lobby.',
      entry,
      lobbyCount,
      tokensRemaining: user.tokens,
      session: sanitizeSessionForUser(session),
    });
  } catch (err) {
    logger.error({ err }, 'joinSession error');
    res.status(500).json({ message: 'Failed to join quiz session' });
  }
};

exports.getLobbyStatus = async (req, res) => {
  try {
    const now = new Date();
    const { sessionKey } = req.params;
    const [dateStr, slot] = String(sessionKey || '').split('_');
    const session =
      isNearbySessionKey(sessionKey)
        ? await ensureSessionDoc(dateStr, slot)
        : await QuizSession.findOne({ sessionKey });
    if (!session) return res.status(404).json({ message: 'Session not found' });

    const [entry, lobbyCount] = await Promise.all([
      QuizEntry.findOne({ sessionKey, userId: req.user._id }).lean(),
      QuizEntry.countDocuments({ sessionKey }),
    ]);

    res.json({
      serverTime: now.toISOString(),
      phase: getPhaseForSession(session, now),
      lobbyCount,
      hasJoined: Boolean(entry),
      disqualified: Boolean(entry?.disqualified),
      canAdminBypass: req.user.role === 'admin',
      session: sanitizeSessionForUser(session),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch lobby status' });
  }
};

exports.getSessionQuestions = async (req, res) => {
  try {
    const now = new Date();
    const { sessionKey } = req.params;
    const isAdminPreview = req.user.role === 'admin' && req.query.adminPreview === '1';

    const [dateStr, slot] = String(sessionKey || '').split('_');
    let session = await QuizSession.findOne({ sessionKey });
    if (!session && isAdminPreview && dateStr && (slot === 'morning' || slot === 'evening')) {
      session = await ensureSessionDoc(dateStr, slot);
    }
    if (!session) return res.status(404).json({ message: 'Quiz session not found' });

    if (isAdminPreview) {
      const durationSeconds = session.durationSeconds || 360;
      const previewEnd = new Date(now.getTime() + durationSeconds * 1000);
      const sanitizedQuestions = (session.questions || []).slice(0, 15).map((q, index) => ({
        index,
        _id: q._id,
        questionText: q.questionText,
        options: q.options,
        topic: q.topic || 'General Awareness',
      }));

      return res.json({
        serverTime: now.toISOString(),
        isAdminPreview: true,
        session: {
          ...sanitizeSessionForUser(session),
          startTime: now,
          endTime: previewEnd,
          resultAt: previewEnd,
          durationSeconds,
        },
        cheatWarnings: 0,
        maxWarnings: 3,
        questions: sanitizedQuestions,
      });
    }

    const entry = await QuizEntry.findOne({ sessionKey, userId: req.user._id });
    if (!entry) {
      return res.status(403).json({ message: 'Join the session via tokens or ad first.' });
    }
    if (entry.disqualified) {
      return res.status(403).json({
        code: 'DISQUALIFIED',
        message: 'Disqualified due to anti-cheat violations.',
      });
    }
    if (entry.submittedAt) {
      return res.status(400).json({
        code: 'ALREADY_SUBMITTED',
        message: 'You have already submitted this session.',
      });
    }

    if (now < session.startTime) {
      return res.status(425).json({
        code: 'NOT_STARTED',
        message: 'Session has not started yet. Wait in lobby.',
        startTime: session.startTime,
        serverTime: now.toISOString(),
      });
    }

    if (now >= session.endTime) {
      return res.status(400).json({
        code: 'SESSION_ENDED',
        message: 'Quiz window (360s) has ended.',
        resultAt: session.resultAt,
      });
    }

    if (!entry.startedQuizAt) {
      entry.startedQuizAt = now;
      await entry.save();
    }

    const sanitizedQuestions = (session.questions || []).slice(0, 15).map((q, index) => ({
      index,
      _id: q._id,
      questionText: q.questionText,
      options: q.options,
      topic: q.topic || 'General Awareness',
    }));

    res.json({
      serverTime: now.toISOString(),
      session: sanitizeSessionForUser(session),
      cheatWarnings: entry.cheatWarnings || 0,
      maxWarnings: 3,
      questions: sanitizedQuestions,
    });
  } catch (err) {
    logger.error({ err }, 'getSessionQuestions error');
    res.status(500).json({ message: 'Failed to load quiz questions' });
  }
};

exports.recordCheatStrike = async (req, res) => {
  try {
    const { sessionKey, reason } = req.body;
    if (!sessionKey) return res.status(400).json({ message: 'sessionKey is required' });

    // Strikes only count while the quiz is running (30s grace for warnings queued offline).
    const session = await QuizSession.findOne({ sessionKey });
    const now = Date.now();
    if (!session || now < session.startTime.getTime() || now > session.endTime.getTime() + 30000) {
      return res.status(400).json({ message: 'This quiz is not running.' });
    }

    // A submitted entry is final, so a late strike can never wipe its score.
    const entry = await QuizEntry.findOneAndUpdate(
      { sessionKey, userId: req.user._id, disqualified: false, submittedAt: null },
      { $inc: { cheatWarnings: 1 } },
      { returnDocument: 'after' }
    );

    if (!entry) {
      return res.status(404).json({ message: 'Active quiz entry not found' });
    }

    await User.findByIdAndUpdate(req.user._id, { $inc: { cheatStrikes: 1 } });

    if (entry.cheatWarnings > 3) {
      const nextSessionKey = getNextSessionKey(sessionKey);
      entry.disqualified = true;
      entry.disqualifiedReason = reason || 'Exceeded 3 anti-cheat warnings (app/screen switch)';
      entry.submittedAt = new Date();
      entry.score = 0;
      await entry.save();

      await User.findByIdAndUpdate(req.user._id, {
        $set: { bannedNextSessionKey: nextSessionKey },
      });
      await del(`user:session:${req.user._id}`).catch(() => {});

      return res.json({
        warnings: entry.cheatWarnings,
        maxWarnings: 3,
        disqualified: true,
        bannedNextSessionKey: nextSessionKey,
        message:
          'Disqualified: More than 3 anti-cheat warnings detected. You are banned for the next session only.',
      });
    }

    res.json({
      warnings: entry.cheatWarnings,
      maxWarnings: 3,
      disqualified: false,
      message: `Anti-cheat Warning ${entry.cheatWarnings}/3: Do not switch apps or leave the quiz screen.`,
    });
  } catch (err) {
    logger.error({ err }, 'recordCheatStrike error');
    res.status(500).json({ message: 'Failed to record anti-cheat event' });
  }
};

exports.submitQuiz = async (req, res) => {
  try {
    const now = new Date();
    const { sessionKey, answers = [], totalTimeMs, adminPreview } = req.body;
    if (!sessionKey) return res.status(400).json({ message: 'sessionKey is required' });

    const isAdminPreview = req.user.role === 'admin' && Boolean(adminPreview);
    const session = await QuizSession.findOne({ sessionKey });
    if (!session) {
      return res.status(404).json({ message: 'Session not found' });
    }

    const answerMap = new Map();
    for (const ans of answers) {
      if (typeof ans?.questionIndex === 'number') {
        answerMap.set(ans.questionIndex, ans);
      }
    }

    if (isAdminPreview) {
      let correctCount = 0;
      let wrongCount = 0;
      const answerReview = (session.questions || []).slice(0, 15).map((q, idx) => {
        const provided = answerMap.get(idx);
        const selectedOption =
          provided && typeof provided.selectedOption === 'number'
            ? provided.selectedOption
            : null;
        const isCorrect = selectedOption !== null && selectedOption === q.correctAnswer;
        if (selectedOption !== null) {
          if (isCorrect) correctCount++;
          else wrongCount++;
        }
        return {
          questionIndex: idx,
          questionText: q.questionText,
          options: q.options,
          topic: q.topic || 'General Awareness',
          correctAnswer: q.correctAnswer,
          selectedOption,
          isCorrect,
        };
      });

      const elapsedMs =
        typeof totalTimeMs === 'number' && totalTimeMs >= 0
          ? Math.min(totalTimeMs, 360000)
          : 0;

      return res.json({
        submitted: true,
        adminPreview: true,
        score: correctCount * 10,
        correctCount,
        wrongCount,
        totalQuestions: Math.min(15, session.questions.length),
        totalTimeMs: elapsedMs,
        answerReview,
        session: sanitizeSessionForUser(session),
        serverTime: now.toISOString(),
      });
    }

    const entry = await QuizEntry.findOne({ sessionKey, userId: req.user._id });

    if (!entry) {
      return res.status(404).json({ message: 'Session or entry not found' });
    }
    if (entry.disqualified) {
      return res.status(403).json({
        code: 'DISQUALIFIED',
        message: 'Entry disqualified due to anti-cheat violations.',
      });
    }
    if (entry.submittedAt) {
      return res.json({
        alreadySubmitted: true,
        score: entry.score,
        correctCount: entry.correctCount,
        wrongCount: entry.wrongCount,
        totalQuestions: session.questions.length,
        resultAt: session.resultAt,
        serverTime: now.toISOString(),
      });
    }

    // Allow a small 15-second network grace buffer past endTime for auto-submit payloads
    if (now.getTime() > session.endTime.getTime() + 15000) {
      return res.status(400).json({ message: 'Submission window closed.' });
    }

    let correctCount = 0;
    let wrongCount = 0;
    const normalizedAnswers = [];

    session.questions.forEach((q, idx) => {
      const provided = answerMap.get(idx);
      const rawSelected = provided?.selectedOption;
      const selected =
        typeof rawSelected === 'number' &&
        Number.isInteger(rawSelected) &&
        rawSelected >= 0 &&
        rawSelected < (q.options?.length || 4)
          ? rawSelected
          : null;
      if (selected !== null) {
        if (selected === q.correctAnswer) correctCount++;
        else wrongCount++;
      }
      normalizedAnswers.push({
        questionIndex: idx,
        selectedOption: selected,
        timeSpentMs: Math.max(0, Math.min(360000, Number(provided?.timeSpentMs) || 0)),
      });
    });

    const serverElapsedMs = Math.min(
      Math.max(0, now.getTime() - (entry.startedQuizAt || session.startTime).getTime()),
      360000
    );
    const minCredibleMs = Math.max(0, serverElapsedMs - 5000);
    const elapsedMs =
      typeof totalTimeMs === 'number' && Number.isFinite(totalTimeMs) && totalTimeMs >= 0
        ? Math.min(Math.max(totalTimeMs, minCredibleMs), 360000)
        : serverElapsedMs;

    const score = correctCount * 10;

    entry.answers = normalizedAnswers;
    entry.correctCount = correctCount;
    entry.wrongCount = wrongCount;
    entry.score = score;
    entry.totalTimeMs = elapsedMs;
    entry.submittedAt = now;
    await entry.save();

    res.json({
      submitted: true,
      score,
      correctCount,
      wrongCount,
      totalQuestions: session.questions.length,
      totalTimeMs: elapsedMs,
      resultAt: session.resultAt,
      serverTime: now.toISOString(),
    });
  } catch (err) {
    logger.error({ err }, 'submitQuiz error');
    res.status(500).json({ message: 'Failed to submit quiz answers' });
  }
};

exports.markPostQuizAdWatched = async (req, res) => {
  try {
    const { sessionKey } = req.body;
    if (typeof sessionKey !== 'string' || !sessionKey.trim()) {
      return res.status(400).json({ message: 'sessionKey is required' });
    }
    const updated = await QuizEntry.findOneAndUpdate(
      { sessionKey: sessionKey.trim(), userId: req.user._id },
      { $set: { postQuizAdWatched: true } }
    );
    if (!updated) {
      return res.status(404).json({ message: 'Quiz entry not found for session' });
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update ad state' });
  }
};

exports.getSessionResults = async (req, res) => {
  try {
    const now = new Date();
    const { sessionKey } = req.params;

    let session = await QuizSession.findOne({ sessionKey });
    if (!session) return res.status(404).json({ message: 'Session not found' });

    const myEntry = await QuizEntry.findOne({ sessionKey, userId: req.user._id }).lean();

    if (now < session.resultAt) {
      return res.json({
        ready: false,
        serverTime: now.toISOString(),
        resultAt: session.resultAt,
        session: sanitizeSessionForUser(session),
        myEntry: myEntry || null,
      });
    }

    if (!session.resultsFinalized || !session.rewardsDistributed) {
      session = await finalizeSessionResults(sessionKey);
    }

    const { page, limit, skip } = parsePagination(req.query, 20, 100);

    const [entries, totalValid, updatedMyEntry, totalParticipants] = await Promise.all([
      QuizEntry.find({ sessionKey, disqualified: false })
        .sort({ score: -1, totalTimeMs: 1, submittedAt: 1, joinedLobbyAt: 1 })
        .skip(skip)
        .limit(limit)
        .populate('userId', 'username fullName nickname')
        .lean(),
      QuizEntry.countDocuments({ sessionKey, disqualified: false }),
      QuizEntry.findOne({ sessionKey, userId: req.user._id }).lean(),
      QuizEntry.countDocuments({ sessionKey }),
    ]);

    const myAnswerMap = new Map();
    if (updatedMyEntry && Array.isArray(updatedMyEntry.answers)) {
      for (const a of updatedMyEntry.answers) {
        if (typeof a?.questionIndex === 'number') {
          myAnswerMap.set(a.questionIndex, a.selectedOption);
        }
      }
    }

    const answerReview = (session.questions || []).slice(0, 15).map((q, idx) => {
      const selectedOption = myAnswerMap.has(idx) ? myAnswerMap.get(idx) : null;
      return {
        questionIndex: idx,
        questionText: q.questionText,
        options: q.options,
        topic: q.topic || 'General Awareness',
        correctAnswer: q.correctAnswer,
        selectedOption,
        isCorrect: selectedOption !== null && selectedOption === q.correctAnswer,
      };
    });

    res.json({
      ready: true,
      serverTime: now.toISOString(),
      resultAt: session.resultAt,
      session: sanitizeSessionForUser(session),
      totalParticipants,
      pagination: buildPaginationMeta(totalValid, page, limit),
      myEntry: updatedMyEntry || null,
      answerReview,
      leaderboard: entries.map((e, i) => ({
        rank: e.rank || skip + i + 1,
        userId: e.userId?._id,
        name: e.userId?.fullName || e.userId?.nickname || e.userId?.username || 'Player',
        score: e.score,
        correctCount: e.correctCount,
        wrongCount: e.wrongCount,
        totalTimeMs: e.totalTimeMs,
        rewardTokens: e.rewardTokens || 0,
        isMe: String(e.userId?._id) === String(req.user._id),
      })),
    });
  } catch (err) {
    logger.error({ err }, 'getSessionResults error');
    res.status(500).json({ message: 'Failed to load session results' });
  }
};

exports.getLatestLeaderboard = async (req, res) => {
  try {
    const now = new Date();
    const recentSessions = await QuizSession.find({ resultAt: { $lte: now } })
      .sort({ resultAt: -1 })
      .limit(12)
      .lean();

    if (recentSessions.length === 0) {
      return res.json({
        session: null,
        leaderboard: [],
        podium: [],
        myEntry: null,
        recentSessions: [],
        prizeTable: PRIZE_TABLE,
        pagination: buildPaginationMeta(0, 1, 20),
      });
    }

    const requestedKey = req.query.sessionKey || recentSessions[0].sessionKey;
    const targetSession = await QuizSession.findOne({ sessionKey: requestedKey });

    if (targetSession) {
      await finalizeSessionResults(targetSession.sessionKey);
    }

    const { page, limit, skip } = parsePagination(req.query, 20, 100);
    const mapEntry = (e, idxBase) => ({
      rank: e.rank || idxBase,
      name: e.userId?.fullName || e.userId?.nickname || e.userId?.username || 'Player',
      score: e.score,
      correctCount: e.correctCount,
      totalTimeMs: e.totalTimeMs,
      rewardTokens: e.rewardTokens || 0,
      isMe: String(e.userId?._id) === String(req.user._id),
    });

    const [entries, totalValid, podiumEntries, myEntryRaw] = await Promise.all([
      QuizEntry.find({ sessionKey: requestedKey, disqualified: false })
        .sort({ score: -1, totalTimeMs: 1, submittedAt: 1, joinedLobbyAt: 1 })
        .skip(skip)
        .limit(limit)
        .populate('userId', 'username fullName nickname')
        .lean(),
      QuizEntry.countDocuments({ sessionKey: requestedKey, disqualified: false }),
      QuizEntry.find({ sessionKey: requestedKey, disqualified: false })
        .sort({ score: -1, totalTimeMs: 1, submittedAt: 1, joinedLobbyAt: 1 })
        .limit(3)
        .populate('userId', 'username fullName nickname')
        .lean(),
      QuizEntry.findOne({ sessionKey: requestedKey, userId: req.user._id }).lean(),
    ]);

    let myEntry = myEntryRaw;
    if (myEntry && !myEntry.disqualified && myEntry.rank == null) {
      const matchedInPage = entries.findIndex((e) => String(e.userId?._id) === String(req.user._id));
      if (matchedInPage !== -1) {
        myEntry = { ...myEntry, rank: entries[matchedInPage].rank || skip + matchedInPage + 1 };
      }
    }

    res.json({
      session: targetSession ? sanitizeSessionForUser(targetSession) : null,
      myEntry: myEntry || null,
      prizeTable: PRIZE_TABLE,
      recentSessions: recentSessions.map((s) => ({
        sessionKey: s.sessionKey,
        title: s.title,
        dateStr: s.dateStr,
        slot: s.slot,
      })),
      podium: podiumEntries.map((e, i) => mapEntry(e, i + 1)),
      leaderboard: entries.map((e, i) => mapEntry(e, skip + i + 1)),
      pagination: buildPaginationMeta(totalValid, page, limit),
    });
  } catch (err) {
    logger.error({ err }, 'getLatestLeaderboard error');
    res.status(500).json({ message: 'Failed to load leaderboard' });
  }
};

exports.getGkNotes = async (req, res) => {
  try {
    await ensureDefaultGkNotes();
    const category = req.query.category && req.query.category !== 'All'
      ? String(req.query.category)
      : null;
    const filter = { active: true, ...(category ? { category } : {}) };
    const hasPaginationQuery = req.query.page !== undefined || req.query.limit !== undefined;
    const { page, limit, skip } = parsePagination(
      req.query,
      hasPaginationQuery ? 10 : 100,
      100
    );

    const [notes, total, categories] = await Promise.all([
      GkNote.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      GkNote.countDocuments(filter),
      GkNote.distinct('category', { active: true }),
    ]);

    res.json({
      notes,
      categories,
      pagination: buildPaginationMeta(total, page, limit),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load GK notes' });
  }
};

// ---------------- ADMIN ENDPOINTS ----------------

exports.adminListSessions = async (req, res) => {
  try {
    const { page, limit, skip } = parsePagination(req.query, 10, 50);
    const [sessions, total] = await Promise.all([
      QuizSession.find({})
        .sort({ startTime: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      QuizSession.countDocuments({}),
    ]);

    const keys = sessions.map((s) => s.sessionKey);
    const counts = await QuizEntry.aggregate([
      { $match: { sessionKey: { $in: keys } } },
      { $group: { _id: '$sessionKey', count: { $sum: 1 } } },
    ]);
    const countMap = Object.fromEntries(counts.map((c) => [c._id, c.count]));

    res.json({
      sessions: sessions.map((s) => ({
        ...sanitizeSessionForUser(s),
        participantCount: countMap[s.sessionKey] || 0,
      })),
      pagination: buildPaginationMeta(total, page, limit),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to list scheduled quiz sessions' });
  }
};

exports.adminGetSession = async (req, res) => {
  try {
    const { dateStr, slot } = req.query;
    if (!dateStr || (slot !== 'morning' && slot !== 'evening')) {
      return res.status(400).json({ message: 'Provide dateStr (YYYY-MM-DD) and slot (morning|evening)' });
    }
    const times = buildSessionTimes(dateStr, slot);
    const existing = await QuizSession.findOne({ sessionKey: times.sessionKey }).lean();

    if (existing) {
      return res.json({ session: existing, isNew: false });
    }

    res.json({
      session: {
        ...times,
        description:
          '15 General Awareness Questions • 360 Seconds • Live Leaderboard & Token Rewards',
        questions: DEFAULT_GS_BANK,
      },
      isNew: true,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load admin session' });
  }
};

exports.adminUpsertSession = async (req, res) => {
  try {
    const { dateStr, slot, title, description, questions } = req.body;
    if (!dateStr || (slot !== 'morning' && slot !== 'evening')) {
      return res.status(400).json({ message: 'dateStr and slot (morning|evening) are required' });
    }
    if (!Array.isArray(questions) || questions.length !== 15) {
      return res.status(400).json({
        message: `Exactly 15 General Awareness (GS) questions are required (received ${
          Array.isArray(questions) ? questions.length : 0
        }).`,
      });
    }

    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      if (!q.questionText || !Array.isArray(q.options) || q.options.length < 2) {
        return res.status(400).json({ message: `Question #${i + 1} is incomplete.` });
      }
      if (typeof q.correctAnswer !== 'number' || q.correctAnswer < 0 || q.correctAnswer >= q.options.length) {
        return res.status(400).json({ message: `Question #${i + 1} has an invalid correctAnswer index.` });
      }
    }

    const times = buildSessionTimes(dateStr, slot);
    const session = await QuizSession.findOneAndUpdate(
      { sessionKey: times.sessionKey },
      {
        $set: {
          ...times,
          title: title || times.title,
          description:
            description ||
            '15 General Awareness Questions • 360 Seconds • Live Leaderboard & Token Rewards',
          questions: questions.map((q) => ({
            questionText: String(q.questionText).trim(),
            options: q.options.map((o) => String(o).trim()),
            correctAnswer: Number(q.correctAnswer),
            topic: q.topic ? String(q.topic).trim() : 'General Awareness',
            explanation: q.explanation ? String(q.explanation).trim() : '',
          })),
          createdBy: req.user._id,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    res.json({
      message: `Scheduled 15 GS questions for ${times.title} (${dateStr})`,
      session,
    });
  } catch (err) {
    logger.error({ err }, 'adminUpsertSession error');
    res.status(500).json({ message: 'Failed to save scheduled GS session' });
  }
};

exports.adminFinalizeSession = async (req, res) => {
  try {
    const { sessionKey } = req.params;
    const session = await finalizeSessionResults(sessionKey);
    if (!session) return res.status(404).json({ message: 'Session not found' });
    if (!session.resultsFinalized) {
      return res.status(400).json({ message: 'Results cannot be finalized before the result time.' });
    }
    res.json({ message: 'Results finalized and rewards distributed.', session });
  } catch (err) {
    res.status(500).json({ message: 'Failed to finalize session' });
  }
};

exports.adminCreateNote = async (req, res) => {
  try {
    const { title, category, summary, content } = req.body;
    if (!title || !content) {
      return res.status(400).json({ message: 'title and content are required' });
    }
    const note = await GkNote.create({
      title,
      category: category || 'General Awareness',
      summary: summary || '',
      content,
      createdBy: req.user._id,
    });
    res.status(201).json({ note });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create GK note' });
  }
};

exports.adminDeleteNote = async (req, res) => {
  try {
    await GkNote.findByIdAndDelete(req.params.id);
    res.json({ message: 'Note deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete GK note' });
  }
};

exports.adminSendNotification = async (req, res) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 100) : '';
    const body = typeof req.body?.body === 'string' ? req.body.body.trim().slice(0, 240) : '';
    const screen = ['home', 'ranking', 'wallet'].includes(req.body?.screen)
      ? req.body.screen
      : 'home';

    if (!title || !body) {
      return res.status(400).json({ message: 'title and body are required.' });
    }

    const { sendFcmToAllUsers } = require('../services/pushNotificationService');
    const result = await sendFcmToAllUsers({
      title,
      body,
      data: { screen, type: 'admin_broadcast' },
    });

    res.json({
      message: `Notification dispatched to ${result.sent}/${result.total} devices.`,
      ...result,
    });
  } catch (err) {
    logger.error({ err }, 'adminSendNotification error');
    res.status(500).json({ message: 'Failed to dispatch FCM notification.' });
  }
};

module.exports.finalizeSessionResults = finalizeSessionResults;
module.exports.ensureSessionDoc = ensureSessionDoc;
