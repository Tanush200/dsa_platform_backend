const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30 (Asia/Kolkata)

/**
 * Return YYYY-MM-DD and clock parts in IST for a given Date.
 */
function getIstDateParts(date = new Date()) {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const year = ist.getUTCFullYear();
  const month = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const day = String(ist.getUTCDate()).padStart(2, '0');
  return {
    dateStr: `${year}-${month}-${day}`,
    hours: ist.getUTCHours(),
    minutes: ist.getUTCMinutes(),
    seconds: ist.getUTCSeconds(),
  };
}

/**
 * Add `days` calendar days to an IST YYYY-MM-DD string.
 */
function addDaysToDateStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/**
 * Convert an IST date string + HH:MM:SS to a UTC Date object.
 */
function istToUtcDate(dateStr, hour, minute, second = 0) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcMs = Date.UTC(y, m - 1, d, hour, minute, second) - IST_OFFSET_MS;
  return new Date(utcMs);
}

/**
 * Build deterministic session window timestamps for morning (10:00 AM IST)
 * or evening (7:00 PM / 19:00 IST) on a given IST dateStr.
 */
function buildSessionTimes(dateStr, slot) {
  if (slot !== 'morning' && slot !== 'evening') {
    throw new Error(`Invalid session slot: ${slot}`);
  }
  const isMorning = slot === 'morning';
  const lobbyOpenAt = istToUtcDate(dateStr, isMorning ? 9 : 18, 55, 0);
  const startTime = istToUtcDate(dateStr, isMorning ? 10 : 19, 0, 0);
  const endTime = istToUtcDate(dateStr, isMorning ? 10 : 19, 6, 0);
  const resultAt = istToUtcDate(dateStr, isMorning ? 10 : 19, 8, 0);

  return {
    sessionKey: `${dateStr}_${slot}`,
    dateStr,
    slot,
    title: isMorning ? 'Morning GS Arena (10:00 AM)' : 'Evening GS Arena (7:00 PM)',
    lobbyOpenAt,
    startTime,
    endTime,
    resultAt,
    durationSeconds: 360,
    entryFeeTokens: 7,
  };
}

/**
 * Given a sessionKey (YYYY-MM-DD_morning|evening), return the immediately following sessionKey.
 */
function getNextSessionKey(sessionKey) {
  const [dateStr, slot] = String(sessionKey).split('_');
  if (slot === 'morning') {
    return `${dateStr}_evening`;
  }
  return `${addDaysToDateStr(dateStr, 1)}_morning`;
}

/**
 * Determine phase for a specific session relative to `now`.
 */
function getPhaseForSession(session, now = new Date()) {
  const t = now.getTime();
  if (t < session.lobbyOpenAt.getTime()) return 'COUNTDOWN';
  if (t < session.startTime.getTime()) return 'LOBBY';
  if (t < session.endTime.getTime()) return 'LIVE';
  if (t < session.resultAt.getTime()) return 'RESULT_WAIT';
  return 'COMPLETED';
}

/**
 * Return the active/upcoming session + most recently completed session for any point in time.
 * - Before 10:08 IST -> Morning session (10:00 AM)
 * - 10:08 IST .. 19:07:59 IST -> Evening session (7:00 PM)
 * - 19:08 IST .. 23:59:59 IST -> Tomorrow Morning session (10:00 AM)
 */
function getCurrentScheduleState(now = new Date()) {
  const { dateStr } = getIstDateParts(now);
  const todayMorning = buildSessionTimes(dateStr, 'morning');
  const todayEvening = buildSessionTimes(dateStr, 'evening');
  const yesterdayStr = addDaysToDateStr(dateStr, -1);
  const tomorrowStr = addDaysToDateStr(dateStr, 1);
  const yesterdayEvening = buildSessionTimes(yesterdayStr, 'evening');
  const tomorrowMorning = buildSessionTimes(tomorrowStr, 'morning');

  let activeSession;
  let latestCompletedSession;

  if (now.getTime() < todayMorning.resultAt.getTime()) {
    activeSession = todayMorning;
    latestCompletedSession = yesterdayEvening;
  } else if (now.getTime() < todayEvening.resultAt.getTime()) {
    activeSession = todayEvening;
    latestCompletedSession = todayMorning;
  } else {
    activeSession = tomorrowMorning;
    latestCompletedSession = todayEvening;
  }

  return {
    serverTime: now.toISOString(),
    phase: getPhaseForSession(activeSession, now),
    activeSession,
    latestCompletedSession,
    upcomingSlots: [todayMorning, todayEvening, tomorrowMorning].filter(
      (s) => s.resultAt.getTime() > now.getTime()
    ),
  };
}

/**
 * Official reward distribution per session rank:
 * 1 -> 600, 2 -> 400, 3 -> 300, 4-10 -> 150, 11-30 -> 75, 31-100 -> 25
 */
function getRewardForRank(rank) {
  if (!rank || rank < 1) return 0;
  if (rank === 1) return 600;
  if (rank === 2) return 400;
  if (rank === 3) return 300;
  if (rank <= 10) return 150;
  if (rank <= 30) return 75;
  if (rank <= 100) return 25;
  return 0;
}

const TOKEN_PACKS = [
  { id: 'pack_100', tokens: 100, amountInr: 9, label: 'Starter Pack', badge: 'MIN TOP-UP' },
  { id: 'pack_300', tokens: 300, amountInr: 25, label: 'Challenger Pack', badge: 'POPULAR' },
  { id: 'pack_650', tokens: 650, amountInr: 49, label: 'Pro Arena Pack', badge: 'BEST VALUE' },
  { id: 'pack_1400', tokens: 1400, amountInr: 99, label: 'Grandmaster Vault', badge: 'MAX BONUS' },
];

const DEFAULT_GS_BANK = [
  {
    questionText: 'Which article of the Indian Constitution abolishes Untouchability?',
    options: ['Article 14', 'Article 17', 'Article 19', 'Article 21'],
    correctAnswer: 1,
    topic: 'Polity',
  },
  {
    questionText: 'Which planet in our solar system has the highest number of known moons?',
    options: ['Jupiter', 'Saturn', 'Uranus', 'Neptune'],
    correctAnswer: 1,
    topic: 'Science & Space',
  },
  {
    questionText: 'The headquarters of the International Court of Justice is located in which city?',
    options: ['Geneva', 'Vienna', 'The Hague', 'Brussels'],
    correctAnswer: 2,
    topic: 'International Orgs',
  },
  {
    questionText: 'Who wrote the famous book "The Discovery of India"?',
    options: ['Mahatma Gandhi', 'Jawaharlal Nehru', 'B.R. Ambedkar', 'Rabindranath Tagore'],
    correctAnswer: 1,
    topic: 'History',
  },
  {
    questionText: 'Which gas is most abundant in Earth’s atmosphere?',
    options: ['Oxygen', 'Carbon Dioxide', 'Nitrogen', 'Argon'],
    correctAnswer: 2,
    topic: 'General Science',
  },
  {
    questionText: 'What is the currency of Japan?',
    options: ['Won', 'Yuan', 'Yen', 'Baht'],
    correctAnswer: 2,
    topic: 'World Economy',
  },
  {
    questionText: 'Which river is known as the "Sorrow of Bihar"?',
    options: ['Ganga', 'Kosi', 'Gandak', 'Son'],
    correctAnswer: 1,
    topic: 'Geography',
  },
  {
    questionText: 'Which vitamin is primarily produced in human skin on exposure to sunlight?',
    options: ['Vitamin A', 'Vitamin C', 'Vitamin D', 'Vitamin K'],
    correctAnswer: 2,
    topic: 'Biology',
  },
  {
    questionText: 'In which year did the Reserve Bank of India (RBI) get nationalized?',
    options: ['1935', '1947', '1949', '1955'],
    correctAnswer: 2,
    topic: 'Indian Economy',
  },
  {
    questionText: 'Which instrument is used to measure atmospheric pressure?',
    options: ['Thermometer', 'Hygrometer', 'Barometer', 'Anemometer'],
    correctAnswer: 2,
    topic: 'Physics',
  },
  {
    questionText: 'Who was the first woman Chief Minister of an Indian state?',
    options: ['Sarojini Naidu', 'Sucheta Kripalani', 'Indira Gandhi', 'Vijaya Lakshmi Pandit'],
    correctAnswer: 1,
    topic: 'Indian Polity',
  },
  {
    questionText: 'Which national park in India is famous for the one-horned rhinoceros?',
    options: ['Jim Corbett', 'Kaziranga', 'Ranthambore', 'Gir'],
    correctAnswer: 1,
    topic: 'Environment',
  },
  {
    questionText: 'What is the SI unit of electrical resistance?',
    options: ['Volt', 'Ampere', 'Ohm', 'Watt'],
    correctAnswer: 2,
    topic: 'Physics',
  },
  {
    questionText: 'The Battle of Plassey was fought in which year?',
    options: ['1757', '1764', '1857', '1748'],
    correctAnswer: 0,
    topic: 'Modern History',
  },
  {
    questionText: 'Which strait separates India from Sri Lanka?',
    options: ['Malacca Strait', 'Bering Strait', 'Palk Strait', 'Hormuz Strait'],
    correctAnswer: 2,
    topic: 'Geography',
  },
];

module.exports = {
  getIstDateParts,
  addDaysToDateStr,
  istToUtcDate,
  buildSessionTimes,
  getNextSessionKey,
  getPhaseForSession,
  getCurrentScheduleState,
  getRewardForRank,
  TOKEN_PACKS,
  DEFAULT_GS_BANK,
};
