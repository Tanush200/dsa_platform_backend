const logger = require('../utils/logger');
const express = require('express');
const router = express.Router();
const { auth, admin } = require('../middleware/auth');
const verifyGate = require('../middleware/verifyGate');
const SurvivalQuestion = require('../models/SurvivalQuestion');
const SurvivalDuel = require('../models/SurvivalDuel');
const DuelProfile = require('../models/DuelProfile');
const { setCache, noCache } = require('../middleware/cache');


const ALLOWED_DOMAINS = new Set(['cs', 'aptitude', 'gk', 'ece', 'me', 'ce', 'upsc']);
const resolveDomain = (raw) => {
    const val = String(raw || 'cs').trim().toLowerCase();
    return ALLOWED_DOMAINS.has(val) ? val : 'cs';
};

router.get('/questions', [auth, verifyGate, setCache(600)], async (req, res) => {
    try {
        const isAdmin = req.user.role === 'admin';
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const rawLimit = parseInt(req.query.limit, 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 50)) : 50;
        const skip = (page - 1) * limit;

        const domainFilter = req.query.domain ? resolveDomain(req.query.domain) : null;
        const query = {
            ...(domainFilter && { domain: domainFilter }),
            ...(!isAdmin && { active: true })
        };

        const total = await SurvivalQuestion.countDocuments(query);
        let qFind = SurvivalQuestion.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit);
        if (!isAdmin) {
            qFind = qFind.select('-correctAnswer -explanation');
        }
        const questions = await qFind.lean();

        res.json({
            questions,
            total,
            hasMore: total > skip + questions.length
        });
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});



router.post('/questions', [auth, verifyGate, admin], async (req, res) => {
    try {
        const {
            questionText, codeSnippet, options, correctAnswer,
            type, difficulty, points, domain, explanation, active
        } = req.body;
        const question = new SurvivalQuestion({
            questionText,
            codeSnippet,
            options,
            correctAnswer,
            type,
            difficulty,
            points,
            domain: resolveDomain(domain),
            explanation,
            active
        });
        await question.save();
        res.status(201).json(question);
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});


router.patch('/questions/:id/toggle', [auth, verifyGate, admin], async (req, res) => {
    try {
        const question = await SurvivalQuestion.findById(req.params.id);
        if (!question) return res.status(404).json({ message: 'Question not found' });
        question.active = !question.active;
        await question.save();
        res.json({ message: `Question ${question.active ? 'activated' : 'deactivated'}`, question });
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});


router.get('/history', [auth, verifyGate, noCache], async (req, res) => {
    try {
        const duels = await SurvivalDuel.find({ 'players.user': req.user.id, status: 'finished' })
            .sort({ finishedAt: -1 })
            .limit(20)
            .populate('players.user', 'username')
            .populate('winner', 'username')
            .lean();
        res.json(duels);
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});


router.get('/duel/:id', auth, verifyGate, async (req, res) => {
    try {
        const duel = await SurvivalDuel.findById(req.params.id)
            .populate('players.user', 'username')
            .populate('winner', 'username')
            .lean();
        if (!duel) return res.status(404).json({ message: 'Duel not found' });
        const isParticipant = duel.players?.some(p => String(p.user?._id || p.user) === String(req.user.id));
        if (req.user.role !== 'admin' && !isParticipant && duel.status !== 'finished') {
            return res.status(403).json({ message: 'Access denied to active survival duel.' });
        }
        res.json(duel);
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});


router.get('/leaderboard', [auth, setCache(300)], async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const rawLimit = parseInt(req.query.limit, 10);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(rawLimit, 50)) : 20;
        const skip = (page - 1) * limit;
        const domain = resolveDomain(req.query.domain);

        let total, topRaw;

        if (domain === 'cs') {
            total = await DuelProfile.countDocuments({ survivalTotalDuels: { $gt: 0 } });
            topRaw = await DuelProfile.find({ survivalTotalDuels: { $gt: 0 } })
                .sort({ survivalElo: -1 })
                .skip(skip)
                .limit(limit)
                .populate('user', 'nickname')
                .lean();
        } else {
            const queryPath = `domainStats.${domain}.totalDuels`;
            const sortPath = `domainStats.${domain}.elo`;

            total = await DuelProfile.countDocuments({ [queryPath]: { $gt: 0 } });
            topRaw = await DuelProfile.find({ [queryPath]: { $gt: 0 } })
                .sort({ [sortPath]: -1 })
                .skip(skip)
                .limit(limit)
                .select('user survivalElo survivalRank survivalWins survivalLosses survivalTotalDuels domainStats')
                .populate('user', 'nickname')
                .lean();
        }

        const top = topRaw.map(profile => {
            if (domain === 'cs') {
                const { domainStats, ...rest } = profile;
                return rest;
            }

            const stats = profile.domainStats?.[domain] || { elo: 1000, rank: 'Recruit', wins: 0, losses: 0, totalDuels: 0 };
            const { domainStats, ...rest } = profile;
            return {
                ...rest,
                survivalElo: stats.elo,
                survivalRank: stats.rank,
                survivalWins: stats.wins,
                survivalLosses: stats.losses,
                survivalTotalDuels: stats.totalDuels
            };
        });

        res.json({
            leaderboard: top,
            total,
            hasMore: total > skip + top.length
        });
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});


router.get('/my-profile', [auth, verifyGate, noCache], async (req, res) => {
    try {
        const domain = resolveDomain(req.query.domain);
        let profile = await DuelProfile.findOne({ user: req.user.id })
            .select('-survivalSeenQuestions -domainStats.cs.seenQuestions -domainStats.aptitude.seenQuestions -domainStats.gk.seenQuestions -domainStats.ece.seenQuestions -domainStats.me.seenQuestions -domainStats.ce.seenQuestions -domainStats.upsc.seenQuestions')
            .lean();

        if (!profile) return res.json({ survivalElo: 1000, survivalRank: 'Recruit', survivalWins: 0, survivalLosses: 0, survivalBestStreak: 0, survivalTotalDuels: 0 });

        if (domain !== 'cs') {
            const stats = profile.domainStats?.[domain] || { elo: 1000, rank: 'Recruit', wins: 0, losses: 0, totalDuels: 0, bestStreak: 0 };
            profile = {
                ...profile,
                survivalElo: stats.elo,
                survivalRank: stats.rank,
                survivalWins: stats.wins,
                survivalLosses: stats.losses,
                survivalTotalDuels: stats.totalDuels,
                survivalBestStreak: stats.bestStreak
            };
        }

        res.json(profile);
    } catch (err) {
        logger.error({ err }, 'survival error');
        return res.status(500).json({ message: 'Server error' });
    }
});

module.exports = router;
