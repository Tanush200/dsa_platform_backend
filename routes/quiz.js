const express = require('express');
const router = express.Router();
const { auth, admin } = require('../middleware/auth');
const { noCache } = require('../middleware/cache');
const quizController = require('../controllers/quizController');

router.use(noCache);

// Player routes
router.get('/dashboard', auth, quizController.getDashboard);
router.post('/join', auth, quizController.joinSession);
router.get('/lobby/:sessionKey', auth, quizController.getLobbyStatus);
router.get('/session/:sessionKey/questions', auth, quizController.getSessionQuestions);
router.post('/cheat-strike', auth, quizController.recordCheatStrike);
router.post('/submit', auth, quizController.submitQuiz);
router.post('/post-ad', auth, quizController.markPostQuizAdWatched);
router.get('/results/:sessionKey', auth, quizController.getSessionResults);
router.get('/leaderboard/latest', auth, quizController.getLatestLeaderboard);
router.get('/notes', auth, quizController.getGkNotes);

// Admin routes
router.get('/admin/sessions', auth, admin, quizController.adminListSessions);
router.get('/admin/session', auth, admin, quizController.adminGetSession);
router.post('/admin/session', auth, admin, quizController.adminUpsertSession);
router.post('/admin/session/:sessionKey/finalize', auth, admin, quizController.adminFinalizeSession);
router.post('/admin/notes', auth, admin, quizController.adminCreateNote);
router.delete('/admin/notes/:id', auth, admin, quizController.adminDeleteNote);
router.post('/admin/notify', auth, admin, quizController.adminSendNotification);

module.exports = router;
