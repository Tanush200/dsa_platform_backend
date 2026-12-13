const logger = require('../utils/logger');
const Duel = require('../models/Duel');
const DuelProblem = require('../models/DuelProblem');
const { v4: uuidv4 } = require('uuid');
const jwt = require('jsonwebtoken');

const queues = {
    speed: [],
    optimization: [],
    bugfix: [],
    reverse: []
};

const socketUserMap = {};

function getRankFromElo(elo) {
    if (elo >= 2000) return 'Grandmaster';
    if (elo >= 1800) return 'Master';
    if (elo >= 1600) return 'Diamond';
    if (elo >= 1400) return 'Platinum';
    if (elo >= 1200) return 'Gold';
    if (elo >= 1000) return 'Silver';
    return 'Bronze';
}

let problemCache = {
    speed: [],
    optimization: [],
    bugfix: [],
    reverse: [],
    lastUpdated: 0
}

async function refreshCache() {
    try {
        const problems = await DuelProblem.find({ active: true }, '_id supportedModes').lean();

        const newCache = { speed: [], optimization: [], bugfix: [], reverse: [] };

        problems.forEach(p => {
            p.supportedModes.forEach(mode => {
                if (newCache[mode]) newCache[mode].push(p._id);
            })
        })

        problemCache = { ...newCache, lastUpdated: Date.now() };
    } catch (error) {
        logger.error({ err: error }, '[Duel] Cache refresh failed');
    }
}

async function getRandomProblem(mode) {
    if (problemCache[mode].length === 0 || Date.now() - problemCache.lastUpdated > 5 * 60 * 1000) {
        await refreshCache();
    }

    const availableIds = problemCache[mode];
    if (!availableIds.length) throw new Error('No problems available for this mode');

    const randomId = availableIds[Math.floor(Math.random() * availableIds.length)];
    return await DuelProblem.findById(randomId).lean();
}





module.exports = function attachDuelSocket(io) {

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
            const user = await User.findById(decoded.id).select('_id isVerified accountStatus passwordChangedAt');
            if (!user) return next(new Error('User identity not found in registry'));
            if (require('../middleware/auth').isStaleToken(decoded, user)) return next(new Error('Session expired'));
            if (!user.isVerified) return next(new Error('Identity verification required'));
            if (user.accountStatus === 'pending_deletion') {
                return next(new Error('Account is pending deletion'));
            }

            socket.userId = decoded.id;
            socket.username = decoded.username;
            next();
        } catch (err) {
            next(new Error('Invalid token'));
        }
    });

    io.on('connection', (socket) => {
        // console.log(`[Duel] Connected: ${socket.username} (${socket.id})`);

        socket.on('duel:joinQueue', async ({ mode = 'speed' } = {}) => {
            const queue = Object.hasOwn(queues, mode) ? queues[mode] : null;
            if (!queue) return socket.emit('duel:error', { message: 'Invalid mode' });

            const alreadyQueued = queue.find(p => p.userId === socket.userId);
            if (alreadyQueued) return socket.emit('duel:error', { message: 'Already in queue' });

            let authoratitiveElo = 1000;
            try {
                const DuelProfile = require('../models/DuelProfile');
                const prof = await DuelProfile.findOne({ user: socket.userId }).select('elo').lean();
                if (prof && typeof prof.elo === 'number') authoratitiveElo = prof.elo;
            } catch {}

            const playerItem = { userId: socket.userId, socketId: socket.id, elo: authoratitiveElo, username: socket.username };
            queue.push(playerItem);
            socketUserMap[socket.id] = { userId: socket.userId, mode };

            socket.emit('duel:queued', { mode, position: queue.length });

            if (queue.length >= 2) {
                queue.sort((a, b) => a.elo - b.elo);
                const player1 = queue.shift();
                const player2 = queue.shift();
                if (player1.botTimer) clearTimeout(player1.botTimer);
                if (player2.botTimer) clearTimeout(player2.botTimer);

                try {
                    const problem = await getRandomProblem(mode);
                    const roomId = uuidv4();

                    const duel = new Duel({
                        players: [player1.userId, player2.userId],
                        problem: problem._id,
                        mode,
                        status: 'active',
                        startedAt: new Date(),
                        roomId
                    });
                    await duel.save();

                    const p1Socket = io.sockets.sockets.get(player1.socketId);
                    const p2Socket = io.sockets.sockets.get(player2.socketId);

                    if (p1Socket) p1Socket.join(roomId);
                    if (p2Socket) p2Socket.join(roomId);

                    const duelData = {
                        duelId: duel._id,
                        roomId,
                        mode,
                        problem: {
                            id: problem._id,
                            title: problem.title,
                            description: problem.description,
                            difficulty: problem.difficulty,
                            tags: problem.tags,
                            publicTestCases: problem.testCases.filter(tc => !tc.isHidden).map(tc => ({
                                input: tc.input,
                                expectedOutput: tc.expectedOutput
                            })),
                            ...(mode === 'bugfix' && { buggyCode: problem.buggyCode }),
                            ...(mode === 'reverse' && { reverseOutput: problem.reverseOutput }),
                            starterCode: problem.starterCode
                        },
                        players: [
                            { userId: player1.userId, username: player1.username, elo: player1.elo },
                            { userId: player2.userId, username: player2.username, elo: player2.elo }
                        ],
                        startedAt: duel.startedAt,
                        durationSeconds: 900
                    };

                    io.to(roomId).emit('duel:matched', duelData);

                    setTimeout(async () => {
                        const liveDuel = await Duel.findById(duel._id);
                        if (liveDuel && liveDuel.status === 'active') {
                            liveDuel.status = 'finished';
                            liveDuel.finishedAt = new Date();
                            await liveDuel.save();
                            io.to(roomId).emit('duel:timeUp', { duelId: duel._id });
                        }
                    }, 900 * 1000);

                } catch (err) {
                    logger.error({ err }, '[Duel] Match creation error');
                    queue.unshift(player2, player1);
                    socket.emit('duel:error', { message: 'Failed to create match. Try again.' });
                }
            } else {
                // Auto AI Bot Matchmaker Fallback after 4 seconds
                playerItem.botTimer = setTimeout(async () => {
                    const idx = queue.findIndex(p => p.userId === playerItem.userId);
                    if (idx === -1) return;
                    queue.splice(idx, 1);

                    const botNames = ['CyberBot_v42', 'AlgoRider_AI', 'ByteSurge', 'ZeroBug_Bot', 'CodePulse_X', 'DevNinja_99'];
                    const mongoose = require('mongoose');
                    const botUserId = new mongoose.Types.ObjectId();
                    const botUsername = botNames[Math.floor(Math.random() * botNames.length)];
                    const botElo = Math.max(800, playerItem.elo + Math.floor(Math.random() * 40) - 20);

                    try {
                        const problem = await getRandomProblem(mode);
                        const roomId = uuidv4();

                        const duel = new Duel({
                            players: [playerItem.userId, botUserId],
                            problem: problem._id,
                            mode,
                            status: 'active',
                            startedAt: new Date(),
                            roomId
                        });
                        await duel.save();

                        const pSocket = io.sockets.sockets.get(playerItem.socketId);
                        if (pSocket) pSocket.join(roomId);

                        const duelData = {
                            duelId: duel._id,
                            roomId,
                            mode,
                            problem: {
                                id: problem._id,
                                title: problem.title,
                                description: problem.description,
                                difficulty: problem.difficulty,
                                tags: problem.tags,
                                publicTestCases: problem.testCases ? problem.testCases.filter(tc => !tc.isHidden).map(tc => ({
                                    input: tc.input,
                                    expectedOutput: tc.expectedOutput
                                })) : [],
                                ...(mode === 'bugfix' && { buggyCode: problem.buggyCode }),
                                ...(mode === 'reverse' && { reverseOutput: problem.reverseOutput }),
                                starterCode: problem.starterCode
                            },
                            players: [
                                { userId: playerItem.userId, username: playerItem.username, elo: playerItem.elo },
                                { userId: botUserId.toString(), username: botUsername, elo: botElo }
                            ],
                            startedAt: duel.startedAt,
                            durationSeconds: 900
                        };

                        io.to(roomId).emit('duel:matched', duelData);

                        let progressCount = 0;
                        const botInterval = setInterval(() => {
                            progressCount++;
                            const total = problem.testCases ? problem.testCases.length : 3;
                            const passed = Math.min(total, progressCount);

                            io.to(roomId).emit('duel:opponentProgress', {
                                userId: botUserId.toString(),
                                username: botUsername,
                                attempts: progressCount,
                                testsPassed: passed,
                                totalTests: total
                            });

                            if (passed >= total) clearInterval(botInterval);
                        }, 18000);

                    } catch (botErr) {
                        logger.error({ err: botErr }, '[Duel Bot Fallback Error]');
                    }
                }, 4000);
            }
        });

        socket.on('duel:leaveQueue', ({ mode = 'speed' }) => {
            const queue = Object.hasOwn(queues, mode) ? queues[mode] : null;
            if (!queue) return;
            const idx = queue.findIndex(p => p.userId === socket.userId);
            if (idx !== -1) queue.splice(idx, 1);
            delete socketUserMap[socket.id];
            socket.emit('duel:leftQueue', { mode });
        });

        socket.on('duel:progressUpdate', ({ roomId, attempts, testsPassed, totalTests }) => {
            if (!roomId || !socket.rooms.has(roomId)) return;
            socket.to(roomId).emit('duel:opponentProgress', {
                userId: socket.userId,
                username: socket.username,
                attempts,
                testsPassed,
                totalTests
            });
        });

        socket.on('duel:surrender', async ({ duelId }) => {
            try {
                const duel = await Duel.findById(duelId);
                if (!duel || duel.status !== 'active') return;
                if (!duel.players.some(p => p.toString() === String(socket.userId))) {
                    return socket.emit('duel:error', { message: 'Unauthorized duel action' });
                }

                const winnerId = duel.players.find(p => p.toString() !== socket.userId);
                const loserId = socket.userId;

                duel.winner = winnerId;
                duel.status = 'finished';
                duel.finishedAt = new Date();

                const DuelProfile = require('../models/DuelProfile');
                async function getOrCreateProfile(uid) {
                    let profile = await DuelProfile.findOne({ user: uid });
                    if (!profile) {
                        profile = new DuelProfile({ user: uid });
                        await profile.save();
                    }
                    return profile;
                }
                function calculateElo(winnerElo, loserElo, K = 32) {
                    const expectedWinner = 1 / (1 + Math.pow(10, (loserElo - winnerElo) / 400));
                    const expectedLoser = 1 / (1 + Math.pow(10, (winnerElo - loserElo) / 400));
                    return {
                        winner: Math.round(winnerElo + K * (1 - expectedWinner)),
                        loser: Math.round(loserElo + K * (0 - expectedLoser))
                    };
                }

                const winnerProfile = await getOrCreateProfile(winnerId.toString());
                const loserProfile = await getOrCreateProfile(loserId.toString());

                const { winner: newWinnerElo, loser: newLoserElo } = calculateElo(winnerProfile.elo, loserProfile.elo);
                const winnerDelta = newWinnerElo - winnerProfile.elo;
                const loserDelta = newLoserElo - loserProfile.elo;

                winnerProfile.elo = newWinnerElo;
                winnerProfile.wins += 1;
                winnerProfile.currentStreak += 1;
                winnerProfile.totalDuels += 1;
                winnerProfile.bestStreak = Math.max(winnerProfile.bestStreak, winnerProfile.currentStreak);
                winnerProfile.lastDuelAt = new Date();
                await winnerProfile.save();

                loserProfile.elo = Math.max(0, newLoserElo);
                loserProfile.losses += 1;
                loserProfile.currentStreak = 0;
                loserProfile.totalDuels += 1;
                loserProfile.lastDuelAt = new Date();
                await loserProfile.save();

                duel.eloChanges = [
                    { user: winnerId, delta: winnerDelta },
                    { user: loserId, delta: loserDelta }
                ];

                await duel.save();

                io.to(duel.roomId).emit('duel:surrendered', {
                    surrenderedBy: socket.userId,
                    winner: winnerId
                });
            } catch (err) {
                logger.error({ err }, 'Surrender Error');
                socket.emit('duel:error', { message: 'Surrender failed' });
            }
        });

        socket.on('socket:joinRoom', async ({ roomId } = {}) => {
            if (typeof roomId !== 'string' || !roomId.trim()) return;
            try {
                const duel = await Duel.findOne({ roomId, players: socket.userId }).select('_id').lean();
                if (!duel) return;
                socket.join(roomId);
            } catch {}
        });

        socket.on('duel:chat', ({ roomId, message }) => {
            if (!roomId || !socket.rooms.has(roomId)) return;
            const sanitized = typeof message === 'string' ? message.trim().slice(0, 200) : '';
            if (!sanitized) return;
            io.to(roomId).emit('duel:chatMessage', {
                userId: socket.userId,
                username: socket.username,
                message: sanitized,
                at: new Date()
            });
        });

        socket.on('duel:finished', async ({ roomId } = {}) => {
            if (!roomId || !socket.rooms.has(roomId)) return;
            try {
                const finishedDuel = await Duel.findOne({ roomId, players: socket.userId, status: 'finished' }).select('_id').lean();
                if (!finishedDuel) return;
                socket.to(roomId).emit('duel:ended');
            } catch {}
        });

        socket.on('disconnect', () => {
            const info = socketUserMap[socket.id];
            if (info) {
                const queue = queues[info.mode];
                if (queue) {
                    const idx = queue.findIndex(p => p.userId === info.userId);
                    if (idx !== -1) queue.splice(idx, 1);
                }
                delete socketUserMap[socket.id];
            }
            // console.log(`[Duel] Disconnected: ${socket.username} (${socket.id})`);
        });
    });
};
