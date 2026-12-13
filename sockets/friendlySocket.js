const crypto = require('crypto');
const mongoose = require('mongoose');
const SurvivalQuestion = require('../models/SurvivalQuestion');
const Duel = require('../models/Duel');
const { redis, getJson, setJson, del } = require('../services/redis');
const { addFriendlyQuestionTimer, addFriendlyEndMatchJob } = require('../services/friendlyQueue');
const { getPercentile } = require('../services/statsService');

const REDIS_FRIENDLY_PREFIX = 'friendly:duel:';

async function evaluateFriendlyAnswer(roomId, userId, selectedOptionIndex, io) {
    const room = await getJson(REDIS_FRIENDLY_PREFIX + roomId);
    if (!room || room.status !== 'active') return;

    const p = room.players[userId];
    if (!p || p.eliminated) return;

    const currentQ = room.questions[p.qIndex];
    if (!currentQ) return;

    const isCorrect = selectedOptionIndex === currentQ.correctAnswer;
    if (isCorrect) {
        p.score += 10;
    }

    const userSocket = io.sockets.sockets.get(p.socketId);
    if (userSocket) {
        userSocket.emit('friendly:roundResult', {
            isCorrect,
            correctAnswer: currentQ.correctAnswer,
            score: p.score
        });
    }

    p.qIndex += 1;

    if (p.qIndex >= room.questions.length) {
        p.finished = true;
    } else {
        setTimeout(() => {
            addFriendlyQuestionTimer(roomId, userId, p.qIndex, 20000);
            if (userSocket) {
                userSocket.emit('friendly:nextQuestion', formatQ(room.questions[p.qIndex], p.qIndex));
            }
        }, 1000);
    }

    await setJson(REDIS_FRIENDLY_PREFIX + roomId, room);

    io.to(roomId).emit('friendly:stateUpdate', {
        players: serializeFriendlyPlayers(room.players),
        domain: room.domain
    });

    await checkFriendlyWinConditions(roomId, io);
}

async function checkFriendlyWinConditions(roomId, io) {
    const room = await getJson(REDIS_FRIENDLY_PREFIX + roomId);
    if (!room) return;

    const players = Object.values(room.players);
    const allFinished = players.every(p => p.finished || p.eliminated);

    if (allFinished) {
        await endFriendlyDuel(roomId, io);
    }
}

async function endFriendlyDuel(roomId, io) {
    const room = await getJson(REDIS_FRIENDLY_PREFIX + roomId);
    if (!room) return;

    const pIds = Object.keys(room.players);
    const scores = pIds.map(id => ({ id, score: room.players[id].score }));

    let winnerId = null;
    if (scores[0].score > scores[1].score) winnerId = scores[0].id;
    else if (scores[1].score > scores[0].score) winnerId = scores[1].id;

    try {
        await addFriendlyEndMatchJob({
            roomId,
            winnerId,
            mode: room.mode,
            shortId: room.shortId,
            players: room.players
        });
    } catch (err) {
        logger.error(err, '[Friendly] Job Enqueue failed');
    }

    const playerIds = Object.keys(room.players);
    const percentileResults = {};
    for (const uid of playerIds) {
        percentileResults[uid] = await getPercentile(uid, 'casual');
    }

    io.to(roomId).emit('friendly:ended', {
        winnerId,
        scores: room.scores,
        percentileResults
    });

    setTimeout(() => del(REDIS_FRIENDLY_PREFIX + roomId), 10 * 60 * 1000);
}

function serializeFriendlyPlayers(players) {
    const result = {};
    for (const [uid, p] of Object.entries(players)) {
        result[uid] = {
            id: uid,
            username: p.username,
            nickname: p.nickname,
            score: p.score,
            qIndex: p.qIndex,
            ready: p.ready,
            finished: p.finished,
            isConnected: !!p.socketId
        };
    }
    return result;
}

function formatQ(q, index) {
    return {
        id: q._id,
        text: q.questionText,
        codeSnippet: q.codeSnippet,
        options: q.options,
        domain: q.domain || 'cs',
        index: index,
        total: 10
    };
}

const jwt = require('jsonwebtoken');

module.exports = function attachFriendlySocket(io) {
    io.use(async (socket, next) => {
        try {
            const token =
                socket.handshake.auth?.token ||
                socket.handshake.query?.token;
            if (!token) return next(new Error('Authentication required'));

            const secret = process.env.JWT_SECRET;
            if (!secret) return next(new Error('Internal Security Error: Missing Key'));
            const decoded = jwt.verify(token, secret, { algorithms: ['HS256'] });

            if (decoded.type !== 'socket_admission') {
                return next(new Error('Invalid token type for socket access'));
            }

            const User = require('../models/User');
            const user = await User.findById(decoded.id).select('_id nickname isVerified accountStatus passwordChangedAt');
            if (!user) return next(new Error('User identity not found in registry'));
            if (require('../middleware/auth').isStaleToken(decoded, user)) return next(new Error('Session expired'));
            if (!user.isVerified) return next(new Error('Identity verification required'));
            if (user.accountStatus === 'pending_deletion') {
                return next(new Error('Account is pending deletion'));
            }

            socket.userId = decoded.id;
            socket.username = decoded.username;
            socket.nickname = user.nickname;
            next();
        } catch (err) {
            next(new Error('Invalid token'));
        }
    });

    io.on('connection', (socket) => {

        socket.on('friendly:create', async ({ mode, domain } = {}) => {
            const shortId = crypto.randomBytes(4).toString('hex').slice(0, 6).toUpperCase();
            const roomId = `friendly_${shortId}`;

            const baseUrl = process.env.FRONTEND_URL || 'https://peak.repliapp.work';
            const inviteLink = `${baseUrl}/join/${shortId}`;

            const shareMessage = `I invite you to a 1v1 Friendly MCQ Duel on Elix. \n\nRoom Code: ${shortId} \nUplink: ${inviteLink}`;
            const roomData = {
                id: roomId,
                shortId: shortId,
                mode: typeof mode === 'string' ? mode.slice(0, 20) : 'speed',
                domain: typeof domain === 'string' && /^[a-z]{2,10}$/.test(domain) ? domain : 'cs',
                status: 'waiting',
                players: {
                    [socket.userId]: {
                        username: socket.username,
                        nickname: socket.nickname,
                        socketId: socket.id,
                        score: 0,
                        qIndex: 0,
                        ready: false,
                        finished: false
                    }
                },
                questions: [],
                inviteLink,
                shareMessage,
                createdAt: Date.now()
            };
            await setJson(REDIS_FRIENDLY_PREFIX + roomId, roomData);
            socket.join(roomId);

            socket.emit('friendly:roomCreated', {
                roomId,
                inviteLink,
                shortId,
                shareMessage
            });
        });

        socket.on('friendly:join', async ({ shortId } = {}) => {
            if (typeof shortId !== 'string' || !/^[A-Z0-9]{4,12}$/i.test(shortId.trim())) {
                return socket.emit('friendly:error', { message: 'Invalid room code' });
            }
            const cleanShortId = shortId.trim().toUpperCase();
            const roomId = `friendly_${cleanShortId}`;
            const room = await getJson(REDIS_FRIENDLY_PREFIX + roomId);

            if (!room) return socket.emit('friendly:error', { message: "Match not found" });

            const isExpired = Date.now() - (room.createdAt || 0) > 20 * 60 * 1000;
            if (room.status === 'finished' || isExpired) {
                return socket.emit('friendly:error', { message: "expired" });
            }

            const isExisting = room.players[socket.userId];

            if (!isExisting && Object.keys(room.players).length >= 2) {
                return socket.emit('friendly:error', { message: "Room full" });
            }

            if (isExisting) {
                room.players[socket.userId].socketId = socket.id;
            } else {
                room.players[socket.userId] = {
                    username: socket.username,
                    nickname: socket.nickname,
                    socketId: socket.id,
                    score: 0,
                    qIndex: 0,
                    ready: false,
                    finished: false
                };
            }

            await setJson(REDIS_FRIENDLY_PREFIX + roomId, room);
            socket.join(roomId);

            io.to(roomId).emit('friendly:stateUpdate', {
                players: serializeFriendlyPlayers(room.players),
                status: room.status,
                domain: room.domain
            });

            if (isExisting && room.status === 'active') {
                const p = room.players[socket.userId];
                if (!p.finished && !p.eliminated) {
                    socket.emit('friendly:started', {
                        totalQuestions: 10,
                        currentQuestion: formatQ(room.questions[p.qIndex], p.qIndex),
                        rejoin: true
                    });
                }
            }
        });

        socket.on('friendly:ready', async ({ roomId }) => {
            if (!roomId) return;
            const room = await getJson(REDIS_FRIENDLY_PREFIX + roomId);
            if (!room || !room.players[socket.userId] || room.status !== 'waiting') return;

            room.players[socket.userId].ready = true;

            const pIds = Object.keys(room.players);
            const allReady = pIds.length === 2 && pIds.every(id => room.players[id].ready);

            if (allReady) {
                room.status = 'active';
                const roomDomain = room.domain || 'cs';
                room.questions = await SurvivalQuestion.aggregate([
                    { $match: { domain: roomDomain, active: true } },
                    { $sample: { size: 10 } }
                ]);
                await setJson(REDIS_FRIENDLY_PREFIX + roomId, room);

                io.to(roomId).emit('friendly:started', {
                    totalQuestions: 10,
                    firstQuestion: formatQ(room.questions[0], 0)
                });

                pIds.forEach(uid => {
                    addFriendlyQuestionTimer(roomId, uid, 0, 20000);
                });
            } else {
                await setJson(REDIS_FRIENDLY_PREFIX + roomId, room);
                io.to(roomId).emit('friendly:readyUpdate', { players: serializeFriendlyPlayers(room.players) });
            }
        });

        socket.on('friendly:answer', async ({ roomId, selectedOptionIndex } = {}) => {
            if (typeof roomId !== 'string' || !roomId) return;
            if (typeof selectedOptionIndex !== 'number' || !Number.isInteger(selectedOptionIndex) || selectedOptionIndex < 0 || selectedOptionIndex > 3) return;
            await evaluateFriendlyAnswer(roomId, socket.userId, selectedOptionIndex, io);
        });

        socket.on('disconnect', async () => {
            const rooms = Array.from(socket.rooms);
            for (const rId of rooms) {
                if (rId.startsWith('friendly_')) {
                    const room = await getJson(REDIS_FRIENDLY_PREFIX + rId);
                    if (room && room.players[socket.userId]) {
                        room.players[socket.userId].socketId = null;
                        await setJson(REDIS_FRIENDLY_PREFIX + rId, room);
                        io.to(rId).emit('friendly:stateUpdate', {
                            players: serializeFriendlyPlayers(room.players)
                        });
                    }
                }
            }
        });
    });
};

module.exports.evaluateFriendlyAnswer = evaluateFriendlyAnswer;
