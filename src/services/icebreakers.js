const ICEBREAKER_BANK = {
  music: [
    'What song has been stuck in your head this week?',
    'If you could see any artist live tonight (past or present), who would it be?',
    'What genre do you listen to when nobody else is around?',
    'What album can you play from start to finish without skipping a single track?',
  ],
  gaming: [
    'What game have you sunk the most hours into without regretting it?',
    'What is the most memorable boss fight or multiplayer moment you have ever had?',
    'Cozy solo games or competitive multiplayer — which side are you on?',
    'If you could erase your memory of one game just to play it fresh again, which one?',
  ],
  movies: [
    'What is a movie everyone loves that you secretly thought was overrated?',
    'What film or show did you watch recently that genuinely surprised you?',
    'Comfort rewatch movie when you have had a long day?',
    'Which movie ending still lives rent-free in your head?',
  ],
  coding: [
    'What is the most satisfying bug you have ever fixed?',
    'Tabs or spaces — and what language feels most like home to you?',
    'What is a side project you would build if you had a free month?',
    'Dark mode forever, or do you know someone brave enough for light mode?',
  ],
  anime: [
    'Which anime got you hooked from episode one?',
    'What is an underrated anime you think more people should watch?',
    'Sub or dub — and is there one show where you break your own rule?',
    'Which anime opening theme do you never skip?',
  ],
  sports: [
    'What is the wildest live sports comeback you have ever witnessed?',
    'Which sport is way harder than it looks on TV?',
    'Would you rather play in a match or watch from the front row?',
    'What athlete or team made you fall in love with sports?',
  ],
  travel: [
    'What place you have visited completely exceeded your expectations?',
    'If you got a free round-trip ticket tomorrow, where are you flying?',
    'Beach town, mountain cabin, or chaotic big city?',
    'What is the best street food or meal you have had away from home?',
  ],
  books: [
    'What book actually changed how you look at things?',
    'Fiction escape or non-fiction deep dives?',
    'What is the last book you stayed up way too late finishing?',
    'Paperback, e-reader, or audiobooks?',
  ],
  art: [
    'What style of art or design instantly catches your eye?',
    'Do you make anything yourself, or mostly love discovering artists?',
    'What color palette or vibe describes your mood today?',
    'If you could master any creative skill overnight, what would it be?',
  ],
  food: [
    'What is your ultimate midnight snack?',
    'What dish from your country should every stranger try at least once?',
    'Sweet breakfast or savory breakfast?',
    'What is one food combination you love that other people think is weird?',
  ],
  fitness: [
    'Morning workouts or late-night sessions?',
    'What keeps you moving on days when motivation is at zero?',
    'Running, lifting, martial arts, or just long walks with headphones?',
    'What fitness milestone felt the best to finally hit?',
  ],
  science: [
    'What space or science fact still blows your mind every time you think about it?',
    'Do you think we will find signs of life beyond Earth in our lifetime?',
    'Which scientific mystery do you want solved most?',
    'Deep ocean exploration or deep space exploration?',
  ],
  general: [
    'What is something small that made your day better recently?',
    'What time is it where you are, and what are you supposed to be doing right now?',
    'What is an unpopular opinion you will gladly defend?',
    'If you could instantly learn any language fluently, which one would you pick?',
    'What is a random skill you have that almost nobody knows about?',
    'Coffee, tea, or pure chaos?',
    'What is the best piece of advice a stranger or friend ever gave you?',
    'If your week had a movie title, what would it be?',
    'Early bird or night owl — and has that ever gotten you in trouble?',
    'What is something you are weirdly nostalgic for?',
  ],
};

/**
 * Pick a random icebreaker prompt tailored to shared interests (if any), avoiding previous IDs.
 *
 * @param {string[]} [sharedInterests=[]]
 * @param {string[]} [excludeIds=[]]
 * @returns {{ id: string, topic: string, text: string }}
 */
function pickIcebreaker(sharedInterests = [], excludeIds = []) {
  const excluded = new Set(excludeIds);
  const candidates = [];

  for (const tag of sharedInterests) {
    const key = String(tag).toLowerCase();
    const list = ICEBREAKER_BANK[key];
    if (list) {
      list.forEach((text, index) => {
        const id = `${key}:${index}`;
        if (!excluded.has(id)) {
          candidates.push({ id, topic: key, text });
        }
      });
    }
  }

  if (candidates.length === 0) {
    ICEBREAKER_BANK.general.forEach((text, index) => {
      const id = `general:${index}`;
      if (!excluded.has(id)) {
        candidates.push({ id, topic: 'general', text });
      }
    });
  }

  // If everything was exhausted, reset to the general pool.
  const pool =
    candidates.length > 0
      ? candidates
      : ICEBREAKER_BANK.general.map((text, index) => ({
          id: `general:${index}`,
          topic: 'general',
          text,
        }));

  const choice = pool[Math.floor(Math.random() * pool.length)];
  return choice;
}

module.exports = {
  ICEBREAKER_BANK,
  pickIcebreaker,
};
