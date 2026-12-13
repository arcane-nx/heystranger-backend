const WYR_PROMPTS = [
  ['Only listen to one song for a year', 'Never hear your favorite song again'],
  ['Live 100 years in the past', 'Live 100 years in the future'],
  ['Always know when someone is lying', 'Always get away with any lie'],
  ['Have free flights for life', 'Have free restaurants for life'],
  ['Master every spoken language', 'Master every musical instrument'],
  ['Explore the deepest ocean', 'Explore outer space'],
  ['Never need sleep again', 'Never feel tired after workouts'],
  ['Have a pause button for life', 'Have a rewind button for 10 seconds'],
  ['Live in a cozy mountain cabin', 'Live in a bustling Tokyo apartment'],
  ['Always have perfect Wi-Fi', 'Always have 100% phone battery'],
];

const TTT_WIN_LINES = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8],
  [0, 3, 6],
  [1, 4, 7],
  [2, 5, 8],
  [0, 4, 8],
  [2, 4, 6],
];

const WORD_CLEAN_RE = /^[\p{L}]{2,32}$/u;

/**
 * Create a new ephemeral in-room mini-game state.
 *
 * @param {'wyr'|'ttt'|'wordchain'} type
 * @param {[string, string]} participants
 * @param {string} starterSocketId
 * @returns {{ ok: boolean, game?: object, error?: string }}
 */
function createGame(type, participants, starterSocketId) {
  const [pA, pB] = participants;
  const other = starterSocketId === pA ? pB : pA;

  if (type === 'wyr') {
    const [optionA, optionB] = WYR_PROMPTS[Math.floor(Math.random() * WYR_PROMPTS.length)];
    return {
      ok: true,
      game: {
        type: 'wyr',
        status: 'active',
        optionA,
        optionB,
        picks: {},
        round: 1,
      },
    };
  }

  if (type === 'ttt') {
    return {
      ok: true,
      game: {
        type: 'ttt',
        status: 'active',
        board: Array(9).fill(null),
        symbols: { [starterSocketId]: 'X', [other]: 'O' },
        turnSocketId: starterSocketId,
        winnerSocketId: null,
        isDraw: false,
      },
    };
  }

  if (type === 'wordchain') {
    const seedWords = ['ocean', 'music', 'planet', 'coffee', 'spark', 'dream', 'travel'];
    const firstWord = seedWords[Math.floor(Math.random() * seedWords.length)];
    return {
      ok: true,
      game: {
        type: 'wordchain',
        status: 'active',
        words: [firstWord],
        usedWords: [firstWord],
        requiredLetter: firstWord[firstWord.length - 1],
        turnSocketId: starterSocketId,
        streak: 0,
      },
    };
  }

  return { ok: false, error: 'Unsupported game type. Use "wyr", "ttt", or "wordchain".' };
}

/**
 * Apply a player move to an active room game.
 *
 * @param {object} game
 * @param {string} socketId
 * @param {[string, string]} participants
 * @param {unknown} move
 * @returns {{ ok: boolean, game?: object, error?: string }}
 */
function applyGameMove(game, socketId, participants, move) {
  if (!game) {
    return { ok: false, error: 'No active game in this room.' };
  }
  const [pA, pB] = participants;
  const partnerId = socketId === pA ? pB : pA;

  if (game.type === 'wyr') {
    if (move === 'next') {
      const [optionA, optionB] = WYR_PROMPTS[Math.floor(Math.random() * WYR_PROMPTS.length)];
      game.optionA = optionA;
      game.optionB = optionB;
      game.picks = {};
      game.status = 'active';
      game.round += 1;
      return { ok: true, game };
    }

    if (move !== 'A' && move !== 'B') {
      return { ok: false, error: 'Pick "A", "B", or "next".' };
    }
    if (game.status !== 'active') {
      return { ok: false, error: 'Round finished. Start the next question.' };
    }
    game.picks[socketId] = move;
    if (game.picks[pA] && game.picks[pB]) {
      game.status = 'revealed';
    }
    return { ok: true, game };
  }

  if (game.type === 'ttt') {
    if (game.status !== 'active') {
      return { ok: false, error: 'Game is already over.' };
    }
    if (game.turnSocketId !== socketId) {
      return { ok: false, error: 'Wait for your turn.' };
    }
    if (!Number.isInteger(move) || move < 0 || move > 8) {
      return { ok: false, error: 'Cell index must be an integer from 0 to 8.' };
    }
    if (game.board[move] !== null) {
      return { ok: false, error: 'Cell is already taken.' };
    }

    const sym = game.symbols[socketId];
    game.board[move] = sym;

    for (const [a, b, c] of TTT_WIN_LINES) {
      if (game.board[a] && game.board[a] === game.board[b] && game.board[a] === game.board[c]) {
        game.status = 'finished';
        game.winnerSocketId = socketId;
        return { ok: true, game };
      }
    }

    if (game.board.every((cell) => cell !== null)) {
      game.status = 'finished';
      game.isDraw = true;
      return { ok: true, game };
    }

    game.turnSocketId = partnerId;
    return { ok: true, game };
  }

  if (game.type === 'wordchain') {
    if (game.turnSocketId !== socketId) {
      return { ok: false, error: 'Wait for your turn.' };
    }
    if (typeof move !== 'string') {
      return { ok: false, error: 'Word must be a string.' };
    }
    const word = move.trim().toLowerCase();
    if (!WORD_CLEAN_RE.test(word)) {
      return { ok: false, error: 'Enter a single word (2–32 letters).' };
    }
    if (!word.startsWith(game.requiredLetter)) {
      return {
        ok: false,
        error: `Word must start with "${game.requiredLetter.toUpperCase()}".`,
      };
    }
    if (game.usedWords.includes(word)) {
      return { ok: false, error: `"${word}" was already used.` };
    }

    game.words.push(word);
    if (game.words.length > 12) {
      game.words.shift();
    }
    game.usedWords.push(word);
    if (game.usedWords.length > 100) {
      game.usedWords.shift();
    }
    game.requiredLetter = word[word.length - 1];
    game.streak += 1;
    game.turnSocketId = partnerId;
    return { ok: true, game };
  }

  return { ok: false, error: 'Unknown game state.' };
}

/**
 * Serialize a game state specifically for a single viewer (hides socket IDs and unrevealed WYR picks).
 *
 * @param {object|null} game
 * @param {string} viewerSocketId
 * @param {[string, string]} participants
 * @returns {object|null}
 */
function serializeGameForViewer(game, viewerSocketId, participants) {
  if (!game) {
    return null;
  }
  const [pA, pB] = participants;
  const partnerId = viewerSocketId === pA ? pB : pA;

  if (game.type === 'wyr') {
    const revealed = game.status === 'revealed';
    return {
      type: 'wyr',
      status: game.status,
      round: game.round,
      optionA: game.optionA,
      optionB: game.optionB,
      myPick: game.picks[viewerSocketId] || null,
      partnerPicked: Boolean(game.picks[partnerId]),
      partnerPick: revealed ? game.picks[partnerId] || null : null,
    };
  }

  if (game.type === 'ttt') {
    return {
      type: 'ttt',
      status: game.status,
      board: [...game.board],
      mySymbol: game.symbols[viewerSocketId],
      isMyTurn: game.status === 'active' && game.turnSocketId === viewerSocketId,
      outcome:
        game.status !== 'finished'
          ? null
          : game.isDraw
            ? 'draw'
            : game.winnerSocketId === viewerSocketId
              ? 'win'
              : 'lose',
    };
  }

  if (game.type === 'wordchain') {
    return {
      type: 'wordchain',
      status: game.status,
      words: [...game.words],
      requiredLetter: game.requiredLetter,
      streak: game.streak,
      isMyTurn: game.turnSocketId === viewerSocketId,
    };
  }

  return null;
}

module.exports = {
  createGame,
  applyGameMove,
  serializeGameForViewer,
};
